package org.outsiders.agent.runtime;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.header.writers.ReferrerPolicyHeaderWriter.ReferrerPolicy;

@Configuration(proxyBeanMethods = false)
class SecurityConfiguration {
    @Bean
    PasswordEncoder passwordEncoder() { return new BCryptPasswordEncoder(); }

    @Bean
    InMemoryUserDetailsManager admins(AgentSettings settings, PasswordEncoder encoder) {
        var admin = settings.admin();
        var users = new InMemoryUserDetailsManager();
        if (!admin.password().isBlank()) {
            users.createUser(User.withUsername(admin.user()).password(encoder.encode(admin.password())).roles("ADMIN").build());
        }
        return users;
    }

    @Bean
    @Order(1)
    SecurityFilterChain adminSecurity(HttpSecurity http, AgentSettings settings) throws Exception {
        AuthenticationEntryPoint challenge = (request, response, failure) -> {
            if (settings.admin().password().isBlank()) {
                reject(response, 503, "admin_disabled");
            } else {
                response.setHeader("WWW-Authenticate", "Basic realm=\"Outsiders Admin\", charset=\"UTF-8\"");
                reject(response, 401, "unauthorized");
            }
        };
        return stateless(http).securityMatcher("/admin", "/admin/**", "/api/admin/**")
                .csrf(csrf -> csrf.spa())
                .authorizeHttpRequests(auth -> auth.anyRequest().hasRole("ADMIN"))
                .httpBasic(basic -> basic.authenticationEntryPoint(challenge))
                .exceptionHandling(errors -> errors.authenticationEntryPoint(challenge))
                .build();
    }

    @Bean
    SecurityFilterChain publicSecurity(HttpSecurity http, AgentSettings settings) throws Exception {
        String pollSecret = settings.jobs().pollSecret();
        String webhookSecret = settings.telegram().webhookSecret();
        // These machine endpoints use explicit secrets, never browser credentials.
        return stateless(http).csrf(AbstractHttpConfigurer::disable)
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers("/api/poll", "/api/eval", "/api/feedback/apply")
                        .access((user, context) -> authorized(pollSecret, bearer(context.getRequest())))
                        .requestMatchers("/telegram/webhook")
                        .access((user, context) -> authorized(webhookSecret,
                                context.getRequest().getHeader("X-Telegram-Bot-Api-Secret-Token")))
                        .anyRequest().permitAll())
                .exceptionHandling(errors -> errors.authenticationEntryPoint((request, response, exception) -> {
                    String path = request.getServletPath();
                    if (path.equals("/telegram/webhook") && webhookSecret.isBlank()) {
                        reject(response, 404, "webhook_not_configured");
                    } else if (!path.equals("/telegram/webhook") && pollSecret.isBlank()) {
                        reject(response, 503, path.endsWith("/apply") ? "feedback_not_configured" : "poll_not_configured");
                    } else {
                        reject(response, 401, "unauthorized");
                    }
                })).build();
    }

    private HttpSecurity stateless(HttpSecurity http) {
        return http.sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(AbstractHttpConfigurer::disable)
                .logout(AbstractHttpConfigurer::disable)
                .headers(headers -> headers.referrerPolicy(policy -> policy.policy(ReferrerPolicy.NO_REFERRER))
                        .contentSecurityPolicy(csp -> csp.policyDirectives(
                                "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
                                + "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'")));
    }

    private static String bearer(HttpServletRequest request) {
        String header = request.getHeader("Authorization");
        return header != null && header.regionMatches(true, 0, "Bearer ", 0, 7) ? header.substring(7).strip() : null;
    }

    private static AuthorizationDecision authorized(String expected, String supplied) {
        return new AuthorizationDecision(!expected.isBlank() && supplied != null && MessageDigest.isEqual(
                expected.getBytes(StandardCharsets.UTF_8), supplied.getBytes(StandardCharsets.UTF_8)));
    }

    private static void reject(HttpServletResponse response, int status, String code) throws IOException {
        response.setStatus(status);
        response.setContentType("application/json");
        response.getWriter().write("{\"error\":\"" + code + "\"}");
    }
}
