import crypto from "crypto"
import { describe, expect, it, vi } from "vitest"
import {
  clearDerivedKeyCacheForTests,
  decryptSettingsValueAtRest,
  encryptSettingsValueAtRest,
  isSettingsValueAtRestEncrypted,
  SETTINGS_VALUE_AT_REST_PREFIX,
} from "@/lib/settings/settings-value-at-rest"

describe("settings-value-at-rest", () => {
  const secret = "test-app-secret-for-unit-tests"

  it("round-trips arbitrary UTF-8 (v2 PBKDF2)", () => {
    const plain = "root-key-αβγ-🔑"
    const enc = encryptSettingsValueAtRest(plain, secret)
    expect(enc.startsWith("enc:v2:")).toBe(true)
    expect(isSettingsValueAtRestEncrypted(enc)).toBe(true)
    expect(decryptSettingsValueAtRest(enc, secret)).toBe(plain)
  })

  it("decrypts legacy v1 ciphertext", () => {
    const plain = "legacy-secret"
    const iv = Buffer.alloc(12, 1)
    const key = crypto.createHash("sha256").update(secret).digest()
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
    const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    const enc = `${SETTINGS_VALUE_AT_REST_PREFIX}${Buffer.concat([iv, tag, ciphertext]).toString("base64")}`
    expect(decryptSettingsValueAtRest(enc, secret)).toBe(plain)
  })

  it("empty string is not encrypted", () => {
    expect(encryptSettingsValueAtRest("", secret)).toBe("")
    expect(isSettingsValueAtRestEncrypted("")).toBe(false)
  })

  it("legacy plaintext passes through decrypt unchanged", () => {
    const legacy = "not-encrypted-yet"
    expect(decryptSettingsValueAtRest(legacy, secret)).toBe(legacy)
    expect(isSettingsValueAtRestEncrypted(legacy)).toBe(false)
  })

  it("wrong secret fails authentication", () => {
    const enc = encryptSettingsValueAtRest("sensitive", secret)
    expect(() => decryptSettingsValueAtRest(enc, "other-secret")).toThrow()
  })

  it("memoizes PBKDF2 key derivation across repeated calls for the same secret", () => {
    clearDerivedKeyCacheForTests()
    const spy = vi.spyOn(crypto, "pbkdf2Sync")
    try {
      const enc1 = encryptSettingsValueAtRest("first", secret)
      const enc2 = encryptSettingsValueAtRest("second", secret)
      expect(decryptSettingsValueAtRest(enc1, secret)).toBe("first")
      expect(decryptSettingsValueAtRest(enc2, secret)).toBe("second")
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("bounds the derived key cache size when many distinct secrets are used", () => {
    clearDerivedKeyCacheForTests()
    const spy = vi.spyOn(crypto, "pbkdf2Sync")
    try {
      for (let i = 0; i < 20; i++) {
        const s = `secret-${i}`
        const enc = encryptSettingsValueAtRest("val", s)
        expect(decryptSettingsValueAtRest(enc, s)).toBe("val")
      }
      // 20 unique secrets -> 20 derivations (not 40, since decrypt reuses encrypt's cached key)
      expect(spy).toHaveBeenCalledTimes(20)
      // Oldest secret ("secret-0") was evicted once cache exceeded 16 entries
      encryptSettingsValueAtRest("again", "secret-0")
      expect(spy).toHaveBeenCalledTimes(21)
    } finally {
      spy.mockRestore()
    }
  })
})
