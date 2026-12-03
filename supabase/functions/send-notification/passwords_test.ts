import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { isStrongPassword } from "../_shared/security/passwords.ts";

Deno.test("the previously shared password is rejected", () => {
  assertEquals(isStrongPassword("king@1234"), false);
});

Deno.test("passwords must include mixed case, a number, and a symbol", () => {
  assertEquals(isStrongPassword("S0lid!Pass"), true);
  assertEquals(isStrongPassword("password"), false);
});