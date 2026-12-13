package org.outsiders.agent.runtime;

import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

@RestControllerAdvice
class ApiErrors {
    static ResponseEntity<?> error(int status, String code) {
        return ResponseEntity.status(status).body(Map.of("error", code));
    }

    static ResponseEntity<?> detail(int status, String code, String message) {
        return ResponseEntity.status(status).body(Map.of("error", code, "detail", message));
    }

    @ExceptionHandler(HistoricalCapture.CaptureException.class)
    ResponseEntity<?> captureFailure(HistoricalCapture.CaptureException error) {
        return detail(error.status, error.code, error.getMessage());
    }

    @ExceptionHandler({HttpMessageNotReadableException.class, MethodArgumentNotValidException.class})
    ResponseEntity<?> invalidBody() { return error(400, "invalid_body"); }

    @ExceptionHandler(MethodArgumentTypeMismatchException.class)
    ResponseEntity<?> invalidParameter(MethodArgumentTypeMismatchException error) {
        return error(400, "invalid_" + error.getName());
    }
}
