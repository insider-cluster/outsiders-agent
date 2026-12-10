package org.outsiders.agent.runtime;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

@Component
@Profile("agent")
class HttpPolicy extends OncePerRequestFilter {
    private final AgentSettings settings;
    private final AgentJobs jobs;

    HttpPolicy(AgentSettings settings, AgentJobs jobs) {
        this.settings = settings;
        this.jobs = jobs;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("X-Frame-Options", "DENY");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Content-Security-Policy",
                "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
                        + "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'");
        if (!jobs.ready()) {
            send(response, 503, "starting_up");
            return;
        }
        String path = request.getServletPath();
        if (path.equals("/admin") || path.startsWith("/admin/") || path.startsWith("/api/admin/")) {
            response.setHeader("Cache-Control", "no-store");
            String password = settings.get("ADMIN_PASSWORD", "");
            if (password.isEmpty()) {
                send(response, 503, "admin_disabled");
                return;
            }
            String authorization = request.getHeader("Authorization");
            if (!matches(authorization, settings.get("ADMIN_USER", "admin"), password)) {
                response.setHeader("WWW-Authenticate", "Basic realm=\"Outsiders Admin\", charset=\"UTF-8\"");
                send(response, 401, "unauthorized");
                return;
            }
        }
        chain.doFilter(request, response);
    }

    private static boolean matches(String header, String user, String password) {
        if (header == null || !header.regionMatches(true, 0, "Basic ", 0, 6)) {
            return false;
        }
        try {
            String value = new String(Base64.getDecoder().decode(header.substring(6).strip()), StandardCharsets.UTF_8);
            int colon = value.indexOf(':');
            return colon >= 0 && JobController.equalSecret(value.substring(0, colon), user)
                    && JobController.equalSecret(value.substring(colon + 1), password);
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    private static void send(HttpServletResponse response, int status, String error) throws IOException {
        response.setContentType("application/json");
        response.setStatus(status);
        response.getWriter().write("{\"error\":\"" + error + "\"}");
    }
}
