import { describe, it, expect } from "vitest";
import { deriveKey, encryptSecret, decryptSecret, maskSecret, safeEqual } from "../server/src/lib/crypto.js";

describe("crypto secretbox", () => {
  const key = deriveKey("unit-test-master-key");

  it("derives a stable 32-byte key and differs per master key", () => {
    expect(key.length).toBe(32);
    expect(deriveKey("unit-test-master-key").equals(key)).toBe(true);
    expect(deriveKey("another").equals(key)).toBe(false);
  });

  it("round-trips ascii, unicode and empty strings", () => {
    for (const s of ["api-key-123", "päss wörd ✓ 日本語", ""]) {
      expect(decryptSecret(encryptSecret(s, key), key)).toBe(s);
    }
  });

  it("uses a fresh IV so equal plaintexts encrypt differently", () => {
    expect(encryptSecret("same", key)).not.toBe(encryptSecret("same", key));
  });

  it("emits a v1:iv:tag:data payload that hides the plaintext", () => {
    const enc = encryptSecret("hunter-secret", key);
    const parts = enc.split(":");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("v1");
    expect(Buffer.from(parts[1]!, "base64").length).toBe(12);
    expect(Buffer.from(parts[2]!, "base64").length).toBe(16);
    expect(enc).not.toContain("hunter-secret");
  });

  it("fails with the wrong key", () => {
    expect(() => decryptSecret(encryptSecret("abc", key), deriveKey("wrong"))).toThrow();
  });

  it("fails when ciphertext, tag or IV is tampered with", () => {
    const [v, iv, tag, data] = encryptSecret("sensitive value", key).split(":") as [string, string, string, string];
    const flip = (b64: string) => {
      const buf = Buffer.from(b64, "base64");
      buf[0] = buf[0]! ^ 0xff;
      return buf.toString("base64");
    };
    expect(() => decryptSecret([v, iv, tag, flip(data)].join(":"), key)).toThrow();
    expect(() => decryptSecret([v, iv, flip(tag), data].join(":"), key)).toThrow();
    expect(() => decryptSecret([v, flip(iv), tag, data].join(":"), key)).toThrow();
  });

  it("rejects malformed payloads and unknown versions", () => {
    expect(() => decryptSecret("garbage", key)).toThrow("Malformed secret payload");
    expect(() => decryptSecret("v1:a:b", key)).toThrow("Malformed secret payload");
    expect(() => decryptSecret("v2:a:b:c", key)).toThrow("Malformed secret payload");
  });

  it("maskSecret shows only the last four characters", () => {
    expect(maskSecret("")).toBe("");
    expect(maskSecret("abcd1234wxyz")).toBe("••••••••wxyz");
    expect(maskSecret("abcd1234wxyz")).not.toContain("abcd");
  });

  it("safeEqual compares by value and length", () => {
    expect(safeEqual("token", "token")).toBe(true);
    expect(safeEqual("token", "tokeN")).toBe(false);
    expect(safeEqual("token", "token2")).toBe(false);
  });
});
