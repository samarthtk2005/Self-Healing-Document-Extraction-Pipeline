import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/logger.js";

describe("redactSecrets", () => {
  it("redacts secret fields, bearer tokens, and URL query credentials", () => {
    expect(
      redactSecrets({
        api_key: "top-secret",
        message:
          "Authorization: Bearer abc123 api_key=other-secret https://example.test/?key=query-secret",
      }),
    ).toEqual({
      api_key: "[REDACTED]",
      message:
        "Authorization: Bearer [REDACTED] api_key=[REDACTED] https://example.test/?key=[REDACTED]",
    });
  });
});
