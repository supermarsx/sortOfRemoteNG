// Test-only rewind to the complete producer used by the Mac SDK builds.
// Neither runtime admission nor checkpoint restoration imports this helper.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { codeTreeDigest } from "../../../scripts/lib/cef-engineering-checkpoint.mjs";
const specs = {
  "scripts/lib/cef-windows-arm-sdk-origin.mjs": {
    current: "27686f649f96ceb7d37acb61ab5b1598aeeb9867302e82099fc80529e6a65848",
    previous:
      "6dc79f277efc50c6105aa737bc348aec04a1c9aa45854630462606664e83dda5",
    pairs: [
      ["20261213.340.1", "20261103.298.1"],
      [
        "c51870f99260fb1fa3a3b3fea2af4ca748f6cb2a1b6f76a87332aef40f95a2fd",
        "e94e940297f9e9121def11a29aa1d1f4eff837cfcaa6da4a66fd0341f71d8e90",
      ],
      [
        "dd95dad5a529e96caba0df08ce136f3d6f4f785486b9c8d86b0b612c972bb253",
        "5aec31b972bdd30bc05a480a9d21af700aed90ed12364c9986f8d1a4dc82e3cd",
      ],
      [
        "eee6d1a4cc9968918c43885e04397717c735e3ffb11440b4afad7202a39025f1",
        "442dde898498335536d158a1c39ca61abec5564bd72437ea43cd5745df0de3a6",
      ],
      ["cpuRate: 7500", "cpuRate: 2500"],
      ["cpuRate === 7500", "cpuRate === 2500"],
    ],
  },
  "scripts/lib/cef-owned-sdk-handoff.mjs": {
    current: "37543f58d48f0af5624876c9bc14902c8234430ebe5e3ce9d3ff896c32f6a830",
    previous:
      "838536692a203dde9a24e2d4c8ce1f337d727b8f74d1f53ee30ff76ccf3c8e5b",
    pairs: [
      [
        "c51870f99260fb1fa3a3b3fea2af4ca748f6cb2a1b6f76a87332aef40f95a2fd",
        "e94e940297f9e9121def11a29aa1d1f4eff837cfcaa6da4a66fd0341f71d8e90",
      ],
    ],
  },
};
export const WINDOWS_READER_PRODUCER =
  "ff122f6f8d23703f4af1a3128172c00a53bcb694d980f813112988fce720c54d";
const digest = (rows) =>
  codeTreeDigest(rows.map((row) => ({ type: "blob", ...row })));
const sha = (raw) => createHash("sha256").update(raw).digest("hex");
const blob = (raw) =>
  createHash("sha1")
    .update("blob " + raw.length + "\0")
    .update(raw)
    .digest("hex");
export function beforeReaderFile(raw, file) {
  const spec = specs[file];
  if (!spec || sha(raw) !== spec.current) return raw;
  let text = raw.toString("utf8");
  for (const [current, previous] of spec.pairs)
    text = text.replaceAll(current, previous);
  const bytes = Buffer.from(text);
  assert.equal(sha(bytes), spec.previous);
  return bytes;
}
export function beforeReader(rows, root, files) {
  if (digest(rows) !== WINDOWS_READER_PRODUCER) return { rows, files };
  const prior = files && new Map(files);
  const previous = rows.map((row) => {
    if (!Object.hasOwn(specs, row.path)) return row;
    const raw = files
      ? files.get(row.path)
      : execFileSync("git", ["cat-file", "blob", "HEAD:" + row.path], {
          cwd: root,
          windowsHide: true,
          timeout: 60000,
        });
    assert.equal(blob(raw), row.sha);
    const old = beforeReaderFile(raw, row.path);
    assert.notEqual(old, raw);
    prior?.set(row.path, old);
    return { ...row, sha: blob(old) };
  });
  assert.equal(
    digest(previous),
    "db62db9ccbf72a1a2644c3d8699f4f330800c1cb0c49a959ed20f322bba26cb6",
  );
  return { rows: previous, files: prior };
}
