// Infra-free: rules for passwords being set.
import { hashPassword, newPasswordSchema } from "../../src/utils/password";

const accepts = (password: string) => newPasswordSchema.safeParse(password).success;

describe("new password rules", () => {
  it("keeps the 8 character minimum", () => {
    expect(accepts("1234567")).toBe(false);
    expect(accepts("12345678")).toBe(true);
  });

  it("limits length in bytes, as bcrypt does", () => {
    expect(accepts("a".repeat(72))).toBe(true);
    expect(accepts("a".repeat(73))).toBe(false);
    expect(accepts("é".repeat(36))).toBe(true);
    expect(accepts("é".repeat(37))).toBe(false);
  });

  it("rejects NUL", () => {
    expect(accepts("synthetic\0password")).toBe(false);
  });

  it("is enforced by hashing, without echoing the password", async () => {
    await expect(hashPassword("a".repeat(73))).rejects.toMatchObject({
      statusCode: 400,
      message: "Invalid password",
    });
  });
});
