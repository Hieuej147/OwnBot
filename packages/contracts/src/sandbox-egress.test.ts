import { describe, expect, test } from "vitest";
import { SandboxEgressBodySchema, effectiveEgressPolicy, parseEgressCeiling, splitByCeiling } from "./sandbox-egress.ts";
import { EgressPolicySchema, SANDBOX_EGRESS_MAX_HOSTS, egressHostProblem } from "./sandbox.ts";

describe("egress hosts (same rules as apps/egress-proxy/wrapper/policy.go)", () => {
  test("exact canonical host names are accepted", () => {
    for (const host of ["api.example.com", "a.b.c.example.org", "xn--bcher-kva.example", "x1-y.example.io", "registry.npmjs.org"]) {
      expect(egressHostProblem(host), host).toBeNull();
    }
  });

  test.each([
    ["", "empty"],
    ["*.example.com", "wildcard"],
    ["1.2.3.4", "numeric_tld"],
    ["0x7f.1", "numeric_tld"],
    ["[::1]", "ip_literal"],
    ["::ffff:1.2.3.4", "ip_literal"],
    ["example.com:443", "ip_literal"],
    ["Example.com", "bad_character"],
    ["bücher.example", "not_ascii"],
    ["localhost", "single_label"],
    ["example.com.", "bad_label"],
    ["-a.example.com", "bad_label"],
    ["a_b.example.com", "bad_character"],
    ["user@example.com", "bad_character"],
    ["example.com/path", "bad_character"],
    ["a .example.com", "not_ascii"],
    [`${"a".repeat(64)}.example.com`, "bad_label"],
    [`${"a.".repeat(127)}com`, "too_long"],
  ])("%j is refused (%s)", (host, problem) => {
    expect(egressHostProblem(host)).toBe(problem);
  });

  test("a body is strict, bounded and has no duplicate", () => {
    expect(SandboxEgressBodySchema.safeParse({ enabled: true, hosts: ["api.example.com"] }).success).toBe(true);
    expect(SandboxEgressBodySchema.safeParse({ enabled: true, hosts: [], revision: 9 }).success).toBe(false);
    expect(SandboxEgressBodySchema.safeParse({ enabled: true, hosts: ["a.example.com", "a.example.com"] }).success).toBe(false);
    const many = Array.from({ length: SANDBOX_EGRESS_MAX_HOSTS + 1 }, (_, index) => `h${index}.example.com`);
    expect(SandboxEgressBodySchema.safeParse({ enabled: true, hosts: many }).success).toBe(false);
    expect(SandboxEgressBodySchema.safeParse({ enabled: true, hosts: many.slice(1) }).success).toBe(true);
  });
});

describe("the operator ceiling", () => {
  test("the effective list is owner ∩ operator in the owner's order, and empty while disabled", () => {
    const ceiling = parseEgressCeiling(" b.example.com,a.example.com\nc.example.com ");
    expect(splitByCeiling(["a.example.com", "x.example.com", "b.example.com"], ceiling)).toEqual({ allowed: ["a.example.com", "b.example.com"], blocked: ["x.example.com"] });
    expect(effectiveEgressPolicy({ enabled: true, hosts: ["x.example.com", "c.example.com"], revision: 4 }, ceiling)).toEqual({ revision: 4, hosts: ["c.example.com"] });
    expect(effectiveEgressPolicy({ enabled: false, hosts: ["c.example.com"], revision: 5 }, ceiling)).toEqual({ revision: 5, hosts: [] });
    // Nothing is ever allowed by default.
    expect(effectiveEgressPolicy({ enabled: true, hosts: ["c.example.com"], revision: 2 }, parseEgressCeiling(undefined))).toEqual({ revision: 2, hosts: [] });
  });

  test("an invalid ceiling refuses to start", () => {
    expect(() => parseEgressCeiling("*.example.com")).toThrow(/SANDBOX_EGRESS_ALLOWED_HOSTS/);
    expect(() => parseEgressCeiling("10.0.0.1")).toThrow(/SANDBOX_EGRESS_ALLOWED_HOSTS/);
  });

  test("the policy sent to the supervisor is validated data only", () => {
    expect(EgressPolicySchema.safeParse({ revision: 1, hosts: ["a.example.com"] }).success).toBe(true);
    expect(EgressPolicySchema.safeParse({ revision: 0, hosts: [] }).success).toBe(false);
    expect(EgressPolicySchema.safeParse({ revision: 1, hosts: ["a.example.com\nhttp_access allow all"] }).success).toBe(false);
  });
});
