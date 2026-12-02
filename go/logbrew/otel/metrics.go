package logbrewotel

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/LogBrewCo/sdk/go/logbrew"
	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

const maxMetricDescription = 1024

// MetricExporterConfig configures the optional OpenTelemetry metric exporter.
type MetricExporterConfig struct {
	// EventIDPrefix prefixes LogBrew metric event IDs. Empty defaults to
	// go_otel.
	EventIDPrefix string
	// Metadata is merged into every exported metric after primitive-only
	// filtering.
	Metadata map[string]any
}

// MetricExporter implements sdkmetric.Exporter by queuing OpenTelemetry data
// points into an app-owned LogBrew client.
type MetricExporter struct {
	client        *logbrew.Client
	eventIDPrefix string
	metadata      map[string]any

	mu       sync.Mutex
	sequence int
	closed   bool
}

var _ sdkmetric.Exporter = (*MetricExporter)(nil)

// NewMetricExporter returns an OpenTelemetry metric exporter for a reader such
// as sdkmetric.NewPeriodicReader. It maps data points the way LogBrew's OTLP
// intake does: gauges and non-monotonic sums become gauges, monotonic sums
// become counters, and each histogram point becomes <name>.count and
// <name>.sum counters. Delivery stays with the LogBrew client.
func NewMetricExporter(client *logbrew.Client, config MetricExporterConfig) (*MetricExporter, error) {
	if client == nil {
		return nil, &logbrew.SdkError{Code: "configuration_error", Message: "OpenTelemetry metric exporter requires a LogBrew client"}
	}
	prefix := strings.TrimSpace(config.EventIDPrefix)
	if prefix == "" {
		prefix = defaultEventIDPrefix
	}
	return &MetricExporter{client: client, eventIDPrefix: prefix, metadata: compactMetadata(config.Metadata)}, nil
}

// Temporality asks for delta points, except for up-down counters: LogBrew
// stores their cumulative value as a gauge and has no shape for their deltas.
func (*MetricExporter) Temporality(kind sdkmetric.InstrumentKind) metricdata.Temporality {
	if kind == sdkmetric.InstrumentKindUpDownCounter || kind == sdkmetric.InstrumentKindObservableUpDownCounter {
		return metricdata.CumulativeTemporality
	}
	return metricdata.DeltaTemporality
}

// Aggregation uses the OpenTelemetry default for each instrument kind.
func (*MetricExporter) Aggregation(kind sdkmetric.InstrumentKind) sdkmetric.Aggregation {
	return sdkmetric.DefaultAggregationSelector(kind)
}

// Export queues one LogBrew metric event per mapped data point. A point LogBrew
// cannot hold, such as a negative counter, is skipped.
func (exporter *MetricExporter) Export(ctx context.Context, resourceMetrics *metricdata.ResourceMetrics) error {
	if err := ctxErr(ctx); err != nil {
		return err
	}
	exporter.mu.Lock()
	defer exporter.mu.Unlock()
	if exporter.closed {
		return &logbrew.SdkError{Code: "shutdown_error", Message: "OpenTelemetry metric exporter is already shut down"}
	}
	if resourceMetrics == nil {
		return nil
	}
	var errs []error
	for _, scope := range resourceMetrics.ScopeMetrics {
		for _, metric := range scope.Metrics {
			for _, point := range metricPoints(metric) {
				metadata := compactMetadata(exporter.metadata)
				metadata["source"] = otelMetadataSource
				metadata["otelMetricType"] = point.otelType
				if name := strings.TrimSpace(scope.Scope.Name); name != "" {
					metadata["instrumentationScopeName"] = name
				}
				for key, value := range projectedAttributes(point.attributes.ToSlice()) {
					metadata[key] = value
				}
				timestamp := point.time
				if timestamp.IsZero() {
					timestamp = time.Now()
				}
				exporter.sequence++
				errs = append(errs, exporter.client.Metric(
					fmt.Sprintf("%s_metric_%d", exporter.eventIDPrefix, exporter.sequence),
					timestamp.UTC().Format(time.RFC3339Nano),
					logbrew.MetricAttributes{
						Name:        point.name,
						Description: boundedText(metric.Description, maxMetricDescription),
						Kind:        point.kind,
						Value:       point.value,
						Unit:        point.unit,
						Temporality: point.temporality,
						Metadata:    metadata,
					},
				))
			}
		}
	}
	return errors.Join(errs...)
}

// ForceFlush has nothing to flush: client.Flush owns delivery.
func (*MetricExporter) ForceFlush(ctx context.Context) error {
	return ctxErr(ctx)
}

// Shutdown stops later exports. It does not flush the LogBrew client.
func (exporter *MetricExporter) Shutdown(ctx context.Context) error {
	if err := ctxErr(ctx); err != nil {
		return err
	}
	exporter.mu.Lock()
	defer exporter.mu.Unlock()
	exporter.closed = true
	return nil
}

type metricPoint struct {
	name, kind, unit, temporality, otelType string
	value                                   float64
	time                                    time.Time
	attributes                              attribute.Set
}

type distributionPoint struct {
	attributes attribute.Set
	time       time.Time
	count      uint64
	sum        float64
}

func metricPoints(metric metricdata.Metrics) []metricPoint {
	name := strings.TrimSpace(metric.Name)
	unit := strings.TrimSpace(metric.Unit)
	if unit == "" {
		unit = "1"
	}
	if name == "" {
		return nil
	}
	switch data := metric.Data.(type) {
	case metricdata.Gauge[int64]:
		return numberPoints(name, unit, "gauge", "instant", "gauge", data.DataPoints)
	case metricdata.Gauge[float64]:
		return numberPoints(name, unit, "gauge", "instant", "gauge", data.DataPoints)
	case metricdata.Sum[int64]:
		return sumPoints(name, unit, data.IsMonotonic, data.Temporality, data.DataPoints)
	case metricdata.Sum[float64]:
		return sumPoints(name, unit, data.IsMonotonic, data.Temporality, data.DataPoints)
	case metricdata.Histogram[int64]:
		return distributionPoints(name, unit, "histogram", data.Temporality, histogramPoints(data.DataPoints))
	case metricdata.Histogram[float64]:
		return distributionPoints(name, unit, "histogram", data.Temporality, histogramPoints(data.DataPoints))
	case metricdata.ExponentialHistogram[int64]:
		return distributionPoints(name, unit, "exponential_histogram", data.Temporality, exponentialPoints(data.DataPoints))
	case metricdata.ExponentialHistogram[float64]:
		return distributionPoints(name, unit, "exponential_histogram", data.Temporality, exponentialPoints(data.DataPoints))
	}
	return nil
}

func sumPoints[N int64 | float64](name, unit string, monotonic bool, temporality metricdata.Temporality, points []metricdata.DataPoint[N]) []metricPoint {
	switch {
	case monotonic && temporality == metricdata.DeltaTemporality:
		return numberPoints(name, unit, "counter", "delta", "sum", points)
	case monotonic && temporality == metricdata.CumulativeTemporality:
		return numberPoints(name, unit, "counter", "cumulative", "sum", points)
	case !monotonic && temporality == metricdata.CumulativeTemporality:
		return numberPoints(name, unit, "gauge", "instant", "sum", points)
	}
	return nil
}

func numberPoints[N int64 | float64](name, unit, kind, temporality, otelType string, points []metricdata.DataPoint[N]) []metricPoint {
	mapped := make([]metricPoint, 0, len(points))
	for _, point := range points {
		value := float64(point.Value)
		if math.IsNaN(value) || math.IsInf(value, 0) || (kind == "counter" && value < 0) {
			continue
		}
		mapped = append(mapped, metricPoint{name, kind, unit, temporality, otelType, value, point.Time, point.Attributes})
	}
	return mapped
}

func histogramPoints[N int64 | float64](points []metricdata.HistogramDataPoint[N]) []distributionPoint {
	mapped := make([]distributionPoint, 0, len(points))
	for _, point := range points {
		mapped = append(mapped, distributionPoint{point.Attributes, point.Time, point.Count, float64(point.Sum)})
	}
	return mapped
}

func exponentialPoints[N int64 | float64](points []metricdata.ExponentialHistogramDataPoint[N]) []distributionPoint {
	mapped := make([]distributionPoint, 0, len(points))
	for _, point := range points {
		mapped = append(mapped, distributionPoint{point.Attributes, point.Time, point.Count, float64(point.Sum)})
	}
	return mapped
}

// distributionPoints maps each point to <name>.count and, when the sum is a
// finite non-negative number a counter can hold, <name>.sum.
func distributionPoints(name, unit, otelType string, temporality metricdata.Temporality, points []distributionPoint) []metricPoint {
	shape := "delta"
	if temporality == metricdata.CumulativeTemporality {
		shape = "cumulative"
	} else if temporality != metricdata.DeltaTemporality {
		return nil
	}
	mapped := make([]metricPoint, 0, 2*len(points))
	for _, point := range points {
		mapped = append(mapped, metricPoint{name + ".count", "counter", "1", shape, otelType, float64(point.count), point.time, point.attributes})
		if !math.IsNaN(point.sum) && !math.IsInf(point.sum, 0) && point.sum >= 0 {
			mapped = append(mapped, metricPoint{name + ".sum", "counter", unit, shape, otelType, point.sum, point.time, point.attributes})
		}
	}
	return mapped
}

func ctxErr(ctx context.Context) error {
	if ctx == nil {
		return nil
	}
	return ctx.Err()
}
