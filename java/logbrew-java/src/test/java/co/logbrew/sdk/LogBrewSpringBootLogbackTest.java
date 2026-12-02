package co.logbrew.sdk;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import org.slf4j.LoggerFactory;
import org.springframework.boot.Banner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Dependency-free test runner for the README Spring Boot Logback setup.
 */
public final class LogBrewSpringBootLogbackTest {
    private static final RecordingTransport TRANSPORT = RecordingTransport.alwaysAccept();

    public static void main(String[] args) {
        SpringApplication application = new SpringApplication(LogBrewConfiguration.class);
        application.setWebApplicationType(WebApplicationType.NONE);
        application.setBannerMode(Banner.Mode.OFF);
        ListAppender<ILoggingEvent> springLogs = new ListAppender<>();
        LogBrewClient client;
        try (ConfigurableApplicationContext context = application.run()) {
            Logger root = (Logger) LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME);
            springLogs.setContext((LoggerContext) LoggerFactory.getILoggerFactory());
            springLogs.start();
            root.addAppender(springLogs);
            client = context.getBean(LogBrewClient.class);
            LoggerFactory.getLogger("checkout.worker").warn("cart queued");
            client.shutdown();
        }

        assertTrue(client.isClosed(), "client closed");
        assertTrue(TRANSPORT.lastBody().orElse("").contains("cart queued"), "log captured after Spring startup");
        for (ILoggingEvent event : springLogs.list) {
            assertTrue(
                !event.getLevel().isGreaterOrEqual(Level.WARN) || !event.getLoggerName().startsWith("org.springframework"),
                "Spring closes the shut-down client quietly: " + event.getFormattedMessage()
            );
        }
        System.out.println("java spring boot logback tests ok (1 tests)");
    }

    @Configuration(proxyBeanMethods = false)
    static class LogBrewConfiguration {
        @Bean
        LogBrewClient logBrewClient() {
            return LogBrewClient.createAutomatic("LOGBREW_INGEST_KEY", "checkout-api", "1.0.0", TRANSPORT);
        }

        @Bean
        LogBrewLogbackAppender logBrewLogbackAppender(LogBrewClient client) {
            LoggerContext context = (LoggerContext) LoggerFactory.getILoggerFactory();
            LogBrewLogbackAppender appender = new LogBrewLogbackAppender(client);
            appender.setContext(context);
            appender.setName("LOGBREW");
            appender.start();
            context.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME).addAppender(appender);
            return appender;
        }
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) {
            throw new AssertionError(label);
        }
    }
}
