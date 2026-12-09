# Copyright (c) 2026 LogBrew
"""LlamaIndex instrumentation that sends traces and errors to LogBrew."""

from llama_index.observability.logbrew._handler import (
    LLAMA_INDEX_LOGBREW_SDK_VERSION,
    LogBrewSpanHandler,
    instrument_llama_index,
)

__all__ = ["LLAMA_INDEX_LOGBREW_SDK_VERSION", "LogBrewSpanHandler", "instrument_llama_index"]
