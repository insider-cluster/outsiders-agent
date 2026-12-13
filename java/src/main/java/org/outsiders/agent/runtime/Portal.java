package org.outsiders.agent.runtime;

import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import org.springframework.web.util.HtmlUtils;
import tools.jackson.databind.node.ObjectNode;

@RestController
class Portal {
    private final AgentSettings settings;
    private final AgentStatus status;
    private final SignalEvents events;
    private final String index;
    private final String admin;

    Portal(AgentSettings settings, AgentStatus status, SignalEvents events) throws IOException {
        this.settings = settings;
        this.status = status;
        this.events = events;
        index = new ClassPathResource("ui/index.html").getContentAsString(StandardCharsets.UTF_8);
        admin = new ClassPathResource("ui/admin.html").getContentAsString(StandardCharsets.UTF_8);
    }

    @GetMapping(value = "/", produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> index(HttpServletRequest request) {
        return ResponseEntity.ok().header("Cache-Control", "no-store").body(index.replace("{{BASE_URL}}", base(request)));
    }

    @GetMapping("/admin")
    ResponseEntity<Void> redirect() {
        return ResponseEntity.status(302).header("Location", "/admin/info").build();
    }

    @GetMapping(value = {"/admin/info", "/admin/evaluations", "/admin/rules", "/admin/operations"},
            produces = MediaType.TEXT_HTML_VALUE)
    String admin() { return admin; }

    @GetMapping(value = "/sitemap.xml", produces = MediaType.APPLICATION_XML_VALUE)
    String sitemap(HttpServletRequest request) {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\"><url><loc>"
                + base(request) + "/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url></urlset>\n";
    }

    @GetMapping("/favicon.ico")
    ResponseEntity<Void> favicon() {
        return ResponseEntity.status(302).header("Location", "/favicon.svg").build();
    }

    @GetMapping("/healthz")
    ObjectNode health() { return status.overview(false); }

    @GetMapping(value = "/api/events", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    ResponseEntity<SseEmitter> events() {
        return ResponseEntity.ok().header("Cache-Control", "no-cache").header("X-Accel-Buffering", "no")
                .body(events.subscribe(Map.of("service", AgentStatus.SERVICE, "signals", status.signalCount())));
    }

    private String base(HttpServletRequest request) {
        String url = settings.publicBaseUrl();
        if (url.isBlank()) {
            String requested = request.getRequestURL().toString();
            url = requested.substring(0, requested.length() - request.getRequestURI().length());
        }
        return HtmlUtils.htmlEscape(url.replaceFirst("/+$", ""));
    }
}
