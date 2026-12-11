const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { sign, verify, createSession, passwordsMatch } = require("../src/auth");

describe("auth cookies", () => {
  const secret = "test-secret-please-change";

  it("firma y verifica un payload", () => {
    const token = sign({ id: "1", role: "host", exp: Date.now() + 10000 }, secret);
    const payload = verify(token, secret);
    assert.equal(payload.role, "host");
  });

  it("rechaza firma inválida y expirados", () => {
    const token = sign({ id: "1", role: "host", exp: Date.now() + 10000 }, secret);
    assert.equal(verify(token + "x", secret), null);
    assert.equal(verify(token, "otra"), null);
    const expired = sign({ id: "1", role: "host", exp: Date.now() - 1 }, secret);
    assert.equal(verify(expired, secret), null);
  });

  it("crea sesión con id único", () => {
    const a = createSession({ role: "participant", name: "Ana", secret });
    const b = createSession({ role: "participant", name: "Ana", secret });
    assert.notEqual(a.payload.id, b.payload.id);
    assert.equal(verify(a.token, secret).name, "Ana");
  });

  it("compara contraseñas en tiempo constante", () => {
    assert.equal(passwordsMatch("hola", "hola"), true);
    assert.equal(passwordsMatch("hola", "chau"), false);
    assert.equal(passwordsMatch("hola", ""), false);
  });
});
