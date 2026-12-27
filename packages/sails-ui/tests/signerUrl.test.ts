import { signerUrlFor } from "../src/lib/signerUrl"

describe("the signer opens on the same local host as the Market, and nowhere else", () => {
  it("localhost and 127.0.0.1 keep their own origin; any other host gets the fixed default", () => {
    expect(signerUrlFor(undefined, "localhost")).toBe("http://localhost:5241/escrow-signer.html")
    expect(signerUrlFor(undefined, "127.0.0.1")).toBe("http://127.0.0.1:5241/escrow-signer.html")
    for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.evil.example", "market.sails.example", "", "[::1]"]) {
      expect(signerUrlFor(undefined, host)).toBe("http://localhost:5241/escrow-signer.html")
    }
  })
  it("a build-time address always wins", () => {
    expect(signerUrlFor("https://signer.example/escrow-signer.html", "127.0.0.1")).toBe("https://signer.example/escrow-signer.html")
  })
})
