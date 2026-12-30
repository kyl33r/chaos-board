// Vendored third-party files (public/vendor/vendor.json) are served exactly as published: each file's sha256 and size
// match what was taken from the npm tarball, and every file in the folder is listed. The hashes live here, not in the
// manifest, because the secret scan reads every hash-shaped run outside test/ as a possible token.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

const dir = `${import.meta.dir}/../public/vendor`;
const manifest = JSON.parse(readFileSync(`${dir}/vendor.json`, "utf8")) as Record<string, any>;
// gridstack 14.1.1: tarball integrity sha512-7oxosr/htheY2QCgONtyMt/lQAS0z/34aQpib7X/VEDTWsINIiJQ/aI7+yVAvoW1GI7BhRBlbo/gXlXhLM/LOg==
const SHA256: Record<string, string> = {
  "gridstack-all.js": "83667b6e2baea97c4cd01f365c5858231192eb1a0ba45ee82af6f11d096aac9f",
  "gridstack.min.css": "74efc82159c5e8d28cb2cebd9f912be9d728bb07fa83896a6b62f4a843207126",
  "gridstack.LICENSE": "699f41ea8adc362300e41bf712a6f10455dab5d0ed365af8f9fa57a3a1a151f6",
};

test("every vendored file matches its recorded hash and size, and is listed", () => {
  const listed: string[] = [];
  for (const [name, pkg] of Object.entries(manifest)) {
    if (name === "_") continue;
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.license).toBe("MIT");
    for (const [file, f] of Object.entries(pkg.files as Record<string, { bytes: number }>)) {
      const bytes = readFileSync(`${dir}/${file}`);
      expect({ file, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }).toEqual({ file, sha256: SHA256[file], bytes: f.bytes });
      listed.push(file);
    }
  }
  expect(listed.sort()).toEqual(Object.keys(SHA256).sort());
  expect(readdirSync(dir).filter((f) => f !== "vendor.json").sort()).toEqual(listed.sort());
});
