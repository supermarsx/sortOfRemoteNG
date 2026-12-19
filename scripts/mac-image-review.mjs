import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { checkpointProfile } from "./lib/cef-engineering-checkpoint.mjs";

async function observe(file) {
  const resolved = await realpath(file);
  const before = await stat(resolved, { bigint: true });
  if (!before.isFile() || before.size > 536870912n) throw new Error("shape");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(resolved)) hash.update(chunk);
  const after = await stat(resolved, { bigint: true });
  if (
    ["ino", "dev", "mtimeNs", "size"].some((k) => before[k] !== after[k]) ||
    (await realpath(file)) !== resolved
  )
    throw new Error("unstable");
  return { resolved, sha256: hash.digest("hex"), size: Number(before.size) };
}
console.log(
  "host",
  process.platform,
  process.arch,
  process.env.ImageOS,
  process.env.ImageVersion,
);
const files = new Map();
for (const target of ["x86_64-apple-darwin", "aarch64-apple-darwin"]) {
  const { inputs } = checkpointProfile(target);
  const { files: rows } = JSON.parse(
    await readFile(inputs + "/tools/" + target + ".json", "utf8"),
  );
  for (const pin of rows) {
    if (pin.path === "cef-ci-runner-" + target + ".json") continue;
    if (
      !/^(Applications\/Xcode_26\.3\.app\/|usr\/local\/Cellar\/python@3\.14\/)/.test(
        pin.path,
      ) ||
      pin.path.includes("..")
    )
      throw new Error("path");
    const file = "/" + pin.path;
    try {
      if (!files.has(file)) files.set(file, await observe(file));
      const row = files.get(file);
      console.log(
        "pin",
        JSON.stringify({
          target,
          file,
          ...row,
          equal: row.sha256 === pin.sha256 && row.size === pin.size,
        }),
      );
    } catch (error) {
      console.log("missing", file, error.code ?? error.message);
    }
  }
}
for (const dir of ["/usr/local/Cellar/python@3.14", "/Applications"]) {
  const names = await readdir(dir).catch(() => []);
  console.log(
    "versions",
    dir,
    names.filter((n) => /^(3\.14\.|Xcode_)/.test(n)).slice(0, 32),
  );
}
for (const file of [
  "/usr/local/bin/python3.14",
  "/usr/local/opt/python@3.14/bin/python3.14",
]) {
  try {
    console.log("candidate", JSON.stringify(await observe(file)));
  } catch (error) {
    console.log("missing", file, error.code ?? error.message);
  }
}
