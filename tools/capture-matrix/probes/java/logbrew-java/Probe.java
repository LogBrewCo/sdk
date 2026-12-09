package probe;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.LogBrewLogbackAppender;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.Map;
import org.slf4j.LoggerFactory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.security.authentication.ProviderManager;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.preauth.PreAuthenticatedAuthenticationProvider;
import org.springframework.security.web.authentication.preauth.RequestHeaderAuthenticationFilter;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestTemplate;

@SpringBootApplication
public class Probe {
    private static final org.slf4j.Logger LOG = LoggerFactory.getLogger("checkout.web");
    private static final String TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    private static final HttpTransport TRANSPORT =
        HttpTransport.builder().endpoint(URI.create(System.getenv("LOGBREW_CAPTURE_ENDPOINT"))).build();
    private static final LogBrewClient CLIENT = LogBrewClient.createAutomatic(
        "LOGBREW_INGEST_KEY",
        "checkout-api",
        "1.2.3",
        TRANSPORT,
        LogBrewClientOptions.builder()
            .context(TelemetryContext.builder()
                .resource(TelemetryResource.builder()
                    .service("checkout-api", "1.2.3")
                    .deployment("production", "checkout@1.2.3")
                    .build())
                .build())
            .build()
    );
    private static String paymentsUrl;

    @Bean
    LogBrewClient logBrewClient() {
        return CLIENT;
    }

    @Bean
    RestTemplate payments() {
        return new RestTemplate();
    }

    // Spring Security signs in the user that a sign-in proxy names in X-Forwarded-User.
    @Bean
    SecurityFilterChain security(HttpSecurity http) throws Exception {
        PreAuthenticatedAuthenticationProvider provider = new PreAuthenticatedAuthenticationProvider();
        provider.setPreAuthenticatedUserDetailsService(signIn -> new User(signIn.getName(), "", List.of()));
        RequestHeaderAuthenticationFilter proxyUser = new RequestHeaderAuthenticationFilter();
        proxyUser.setPrincipalRequestHeader("X-Forwarded-User");
        proxyUser.setExceptionIfHeaderMissing(false);
        proxyUser.setAuthenticationManager(new ProviderManager(provider));
        return http.addFilter(proxyUser).authorizeHttpRequests(requests -> requests.anyRequest().permitAll()).build();
    }

    @RestController
    static class CheckoutController {
        private final RestTemplate payments;

        CheckoutController(RestTemplate payments) {
            this.payments = payments;
        }

        @GetMapping("/checkout/{cartId}")
        String checkout(@PathVariable String cartId) {
            LOG.info("checkout started");
            return "ok";
        }

        @GetMapping("/fail/{cartId}")
        String fail(@PathVariable String cartId) {
            LOG.warn("payment step failing");
            return payments.getForObject(paymentsUrl + "/charges/" + cartId, String.class);
        }
    }

    public static void main(String[] args) throws Exception {
        HttpServer paymentProvider = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        paymentProvider.createContext("/", exchange -> {
            exchange.sendResponseHeaders(503, -1);
            exchange.close();
        });
        paymentProvider.start();
        paymentsUrl = "http://127.0.0.1:" + paymentProvider.getAddress().getPort();
        SpringApplication application = new SpringApplication(Probe.class);
        application.setDefaultProperties(Map.of(
            "server.port", "0",
            "spring.main.banner-mode", "off",
            "logbrew.servlet.user-from-principal", "true"
        ));
        ConfigurableApplicationContext context = application.run(args);
        // Spring Boot resets Logback while it starts, so the appender is attached afterwards.
        LogBrewLogbackAppender appender = new LogBrewLogbackAppender(CLIENT, TRANSPORT, false);
        appender.setContext((LoggerContext) LoggerFactory.getILoggerFactory());
        appender.setName("LOGBREW");
        appender.start();
        ((Logger) LOG).addAppender(appender);
        String base = "http://127.0.0.1:" + context.getEnvironment().getProperty("local.server.port");
        HttpClient http = HttpClient.newHttpClient();
        String campaign = "?utm_source=newsletter&utm_medium=email&utm_campaign=spring";
        for (String path : new String[] {"/checkout/cart-1" + campaign, "/fail/cart-2"}) {
            HttpRequest request = HttpRequest.newBuilder(URI.create(base + path))
                .header("traceparent", TRACEPARENT)
                .header("Referer", "https://news.example.org/issue/12")
                .header("X-Forwarded-User", "user_123")
                .build();
            System.out.println(path + " -> " + http.send(request, HttpResponse.BodyHandlers.ofString()).statusCode());
        }
        appender.stop();
        // Spring calls the client bean's inferred shutdown() destroy method, which drains the queue.
        context.close();
        paymentProvider.stop(0);
    }
}
