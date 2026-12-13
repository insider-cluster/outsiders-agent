package org.outsiders.agent.edgar;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Pattern;
import org.outsiders.agent.rules.Purchase;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class SecClient {
    private static final Logger LOGGER = LoggerFactory.getLogger(SecClient.class);
    private static final Pattern INDEX_HEADER = Pattern.compile("^---.*$", Pattern.MULTILINE);
    private static final Pattern INDEX_ROW =
            Pattern.compile("^(\\S+(?: \\S+)*?)\\s{2,}(.+?)\\s{2,}(\\d+)\\s+(\\d{8})\\s+(\\S+)\\s*$");
    private static final Pattern MISSING = Pattern.compile("<Code>\\s*AccessDenied\\s*</Code>", Pattern.CASE_INSENSITIVE);
    private static final Pattern ENTRY = Pattern.compile("<entry>(.*?)</entry>", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern ACCESSION = Pattern.compile("accession-number=([^<\\s\"'&]+)");
    private static final Pattern FORM = Pattern.compile("<category[^>]*term=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern LINK = Pattern.compile("<link[^>]*href=\"([^\"]+)\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern SUMMARY = Pattern.compile("<summary[^>]*>(.*?)</summary>", Pattern.DOTALL | Pattern.CASE_INSENSITIVE);
    private static final Pattern FILED = Pattern.compile("Filed:\\s*(\\d{4}-\\d{2}-\\d{2})", Pattern.CASE_INSENSITIVE);
    private static final Pattern UPDATED = Pattern.compile("<updated>\\s*(\\d{4}-\\d{2}-\\d{2})", Pattern.CASE_INSENSITIVE);
    private static final Pattern CIK = Pattern.compile("/edgar/data/(\\d+)/");
    private static final Set<String> FORM_TYPES = Set.of("4", "4/A");
    private static final int MAX_ATTEMPTS = 5;
    private static final Duration TIMEOUT = Duration.ofSeconds(30);

    public record Filing(String form, String accession, String cik, String filed, String href) {}

    public record Capture(LocalDate day, int indexRows, int form4Filings, int documents, int documentErrors,
                          long indexMs, long documentsMs, List<Filing> filings, List<Purchase> purchases) {}

    public record DailyIndex(int rows, List<Filing> filings) {}

    public static final class SecException extends IOException {
        private final int status;

        SecException(String message, int status) {
            super(message);
            this.status = status;
        }

        public int status() {
            return status;
        }
    }

    private record Download(Filing filing, List<Purchase> purchases, boolean failed) {}

    private final String archives;
    private final String userAgent;
    private final int workers;
    private final long intervalNanos;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(TIMEOUT)
            .followRedirects(HttpClient.Redirect.NORMAL).build();
    private final Form4Parser parser = new Form4Parser();
    private final Object rateLock = new Object();
    private long nextRequest = System.nanoTime();
    private Instant cooldown = Instant.EPOCH;

    public SecClient(String archives, String userAgent, int maxRps, int workers) {
        if (userAgent == null || !userAgent.contains("@")) {
            throw new IllegalArgumentException("SEC_USER_AGENT must contain a name and email");
        }
        this.archives = archives.replaceFirst("/+$", "") + "/";
        this.userAgent = userAgent;
        this.workers = Math.max(1, Math.min(workers, 10));
        this.intervalNanos = Duration.ofMillis((long) Math.ceil(1000.0 / Math.max(1, Math.min(maxRps, 10)))).toNanos();
    }

    public Capture captureDay(LocalDate day, int limit) throws IOException, InterruptedException {
        long started = System.nanoTime();
        var index = indexFilings(day);
        long indexMs = elapsedMillis(started);
        long documentStart = System.nanoTime();
        var filings = new ArrayList<Filing>();
        var purchases = new ArrayList<Purchase>();
        List<Callable<Download>> jobs = index.filings().stream().filter(row -> !row.cik().isEmpty() && !row.accession().isEmpty())
                .limit(Math.max(0, limit)).<Callable<Download>>map(row -> () -> download(row)).toList();
        int failures = 0;
        if (!jobs.isEmpty()) {
            try (var pool = Executors.newFixedThreadPool(Math.min(workers, jobs.size()), Thread.ofVirtual().factory())) {
                for (var future : pool.invokeAll(jobs)) {
                    Download result = future.get();
                    if (result.failed()) {
                        failures++;
                    } else if (result.filing() != null) {
                        filings.add(result.filing());
                        purchases.addAll(result.purchases());
                    }
                }
            } catch (ExecutionException error) {
                throw new IOException("EDGAR download worker failed", error.getCause());
            }
        }
        return new Capture(day, index.rows(), index.filings().size(), jobs.size(), failures, indexMs,
                elapsedMillis(documentStart), filings, purchases);
    }

    private Download download(Filing filing) throws InterruptedException {
        try {
            String document = get(filingPath(filing));
            if (document == null || document.isEmpty()) {
                return new Download(null, List.of(), false);
            }
            var rows = parser.parse(document, new Form4Parser.Filing(filing.accession(), filing.filed(), "US"), false);
            return new Download(filing, rows, false);
        } catch (IOException | IllegalArgumentException error) {
            LOGGER.warn("Form 4 fetch failed for {}: {}", filing.accession(), error.getMessage());
            return new Download(null, List.of(), true);
        }
    }

    public List<Purchase> downloadFiling(Filing filing) throws IOException, InterruptedException {
        String document = get(filingPath(filing));
        if (document == null) {
            throw new SecException("Form 4 document not found", 404);
        }
        return parser.parse(document, new Form4Parser.Filing(filing.accession(), filing.filed(), "US"), true);
    }

    private static String filingPath(Filing filing) {
        String cik = filing.cik().replaceFirst("^0+", "");
        String accession = filing.accession();
        if (!cik.matches("\\d+") || !accession.matches("[0-9-]+")) {
            throw new IllegalArgumentException("Invalid EDGAR filing reference");
        }
        return "edgar/data/" + cik + "/" + accession.replace("-", "") + "/" + accession + ".txt";
    }

    public List<Filing> discoverLatest(String atomUrl, int maxPages) throws IOException, InterruptedException {
        var filings = new LinkedHashMap<String, Filing>();
        for (int page = 0; page < Math.max(1, Math.min(100, maxPages)); page++) {
            String separator = atomUrl.contains("?") ? "&" : "?";
            String body = request(URI.create(page == 0 ? atomUrl : atomUrl + separator + "start=" + page * 100));
            if (body == null) {
                break;
            }
            int count = 0;
            var entries = ENTRY.matcher(body);
            while (entries.find()) {
                String block = entries.group(1);
                String accession = first(ACCESSION, block);
                if (accession.isEmpty()) {
                    continue;
                }
                count++;
                String form = first(FORM, block);
                String href = first(LINK, block);
                String cik = first(CIK, href);
                String summary = first(SUMMARY, block).replace("&lt;", "<").replace("&gt;", ">")
                        .replace("&nbsp;", " ").replaceAll("<[^>]+>", " ");
                String filed = first(FILED, summary);
                if (filed.isEmpty()) {
                    filed = first(UPDATED, block);
                }
                if (FORM_TYPES.contains(form) && !cik.isEmpty() && !filed.isEmpty()) {
                    filings.putIfAbsent(accession, new Filing(form, accession, cik, filed, href));
                }
            }
            if (count < 100) {
                break;
            }
        }
        return List.copyOf(filings.values());
    }

    private static String first(Pattern pattern, String text) {
        var match = pattern.matcher(text);
        return match.find() ? match.group(1) : "";
    }

    public DailyIndex indexFilings(LocalDate day) throws IOException, InterruptedException {
        int quarter = (day.getMonthValue() - 1) / 3 + 1;
        String date = DateTimeFormatter.BASIC_ISO_DATE.format(day);
        String body = get("edgar/daily-index/" + day.getYear() + "/QTR" + quarter + "/form." + date + ".idx");
        if (body == null) {
            return new DailyIndex(0, List.of());
        }
        var header = INDEX_HEADER.matcher(body);
        if (!header.find()) {
            throw new IOException("Unrecognized EDGAR daily index");
        }

        int rows = 0;
        var filings = new ArrayList<Filing>();
        for (String line : body.substring(header.end()).split("\\R")) {
            var match = INDEX_ROW.matcher(line);
            if (!match.matches()) {
                continue;
            }
            rows++;
            String form = match.group(1);
            if (FORM_TYPES.contains(form)) {
                String file = match.group(5);
                String accession = file.substring(file.lastIndexOf('/') + 1).replaceFirst("\\.txt$", "");
                String filed = match.group(4).replaceFirst("(\\d{4})(\\d{2})(\\d{2})", "$1-$2-$3");
                filings.add(new Filing(form, accession, match.group(3), filed, archives + file));
            }
        }
        return new DailyIndex(rows, filings);
    }

    private String get(String path) throws IOException, InterruptedException {
        return request(URI.create(archives + path));
    }

    private String request(URI url) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(url).timeout(TIMEOUT).header("User-Agent", userAgent)
                .header("Accept", "application/xml,text/xml,text/html;q=0.9,*/*;q=0.8").build();
        IOException lastError = null;
        for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            throttle();
            long backoff = Math.round(1000 * (1 << attempt) * ThreadLocalRandom.current().nextDouble(0.5, 1.0));
            HttpResponse<String> response = null;
            try {
                response = http.send(request, HttpResponse.BodyHandlers.ofString());
            } catch (IOException networkError) {
                lastError = networkError;
            }
            if (response != null) {
                int status = response.statusCode();
                if (status == 200) {
                    return response.body();
                }
                if (status == 404 || status == 403 && MISSING.matcher(response.body()).find()) {
                    return null;
                }
                if (status == 403) {
                    throw new SecException("EDGAR blocked access (403). Check SEC_USER_AGENT or wait for the SEC to lift the block.", status);
                }
                lastError = new SecException("EDGAR returned HTTP " + status + " for " + url, status);
                if (status != 408 && status != 429 && (status < 500 || status >= 600)) {
                    throw lastError;
                }
                var delay = retryAfter(response.headers().firstValue("retry-after").orElse(""));
                if (status == 429 || !delay.isZero()) {
                    var minimum = Duration.ofMillis(backoff);
                    var until = Instant.now().plus(delay.compareTo(minimum) > 0 ? delay : minimum);
                    synchronized (rateLock) {
                        if (cooldown.isBefore(until)) {
                            cooldown = until;
                        }
                    }
                }
            }
            if (attempt + 1 < MAX_ATTEMPTS) {
                LOGGER.warn("Retrying EDGAR request to {}: {}", url, lastError.getMessage());
                Thread.sleep(backoff);
            }
        }
        throw lastError;
    }

    private void throttle() throws InterruptedException {
        while (true) {
            Duration wait;
            synchronized (rateLock) {
                long now = System.nanoTime();
                wait = Duration.ofNanos(nextRequest - now);
                var remainingCooldown = Duration.between(Instant.now(), cooldown);
                if (remainingCooldown.compareTo(wait) > 0) {
                    wait = remainingCooldown;
                }
                if (wait.isNegative() || wait.isZero()) {
                    nextRequest = now + intervalNanos;
                    return;
                }
            }
            // Recheck after waiting: another worker may have received Retry-After.
            Thread.sleep(wait);
        }
    }

    private static Duration retryAfter(String value) {
        try {
            if (value.matches("\\d+")) {
                var duration = Duration.ofSeconds(Long.parseLong(value));
                Instant.now().plus(duration); // Ignore values outside the time range.
                return duration;
            }
            var retry = ZonedDateTime.parse(value, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant();
            var delay = Duration.between(Instant.now(), retry);
            return delay.isNegative() ? Duration.ZERO : delay;
        } catch (java.time.DateTimeException | ArithmeticException | NumberFormatException invalidHeader) {
            return Duration.ZERO;
        }
    }

    private static long elapsedMillis(long start) {
        return Duration.ofNanos(System.nanoTime() - start).toMillis();
    }
}
