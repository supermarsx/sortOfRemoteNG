import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { cefHookArguments } from "../../scripts/cef-runtime-ci.mjs";

const exec = promisify(execFile);

// Exact date_util.py from chromiumembedded/cef 682c378d, including final LF.
// https://github.com/chromiumembedded/cef/blob/682c378d70d5780061e96644dca16ddd8fd157a9/LICENSE.txt
const helper = `# Copyright (c) 2011 The Chromium Embedded Framework Authors. All rights
# reserved. Use of this source code is governed by a BSD-style license that
# can be found in the LICENSE file.

from __future__ import absolute_import
import datetime


def get_year():
  """ Returns the current year. """
  return str(datetime.datetime.now().year)


def get_date():
  """ Returns the current date. """
  return datetime.datetime.now().strftime('%B %d, %Y')
`;

async function fixture(t) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "CEF Mac year ")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const cef = path.join(root, "cef");
  const tools = path.join(cef, "tools");
  const dateFile = path.join(tools, "date_util.py");
  await mkdir(tools, { recursive: true });
  await writeFile(dateFile, helper);
  await writeFile(
    path.join(tools, "gclient_util.py"),
    `import subprocess
def RunAction(directory, command):
 result=subprocess.run(command,cwd=directory)
 if result.returncode: raise SystemExit(result.returncode)
`,
  );
  await writeFile(
    path.join(tools, "gclient_hook.py"),
    `import os,sys
from gclient_util import RunAction
cef=os.path.abspath(os.path.join(os.path.dirname(__file__),os.pardir))
RunAction(os.getcwd() if os.environ.get('WRONG_CWD') else cef,[sys.executable,'tools/version_manager.py','-u','--fast-check'])
RunAction(cef,[sys.executable,'tools/patcher.py'])
`,
  );
  await writeFile(
    path.join(tools, "version_manager.py"),
    `import os,sys
from date_util import get_year,get_date
assert sys.argv[1:]==['-u','--fast-check']
assert os.path.dirname(os.path.abspath(__file__))==os.path.join(os.getcwd(),'tools')
assert get_date()
print(get_year())
sys.exit(int(os.environ.get('EXIT_CODE','0')))
`,
  );
  await writeFile(
    path.join(tools, "patcher.py"),
    `from date_util import get_year
import datetime
assert get_year()==str(datetime.datetime.now().year)
print('patcher')
`,
  );
  const run = (mode, env = {}) =>
    exec(
      process.platform === "win32" ? "python" : "python3",
      cefHookArguments(cef, root, mode),
      {
        cwd: root,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          SOURCE_DATE_EPOCH: "1790626028",
          ...env,
        },
      },
    );
  return { root, cef, dateFile, run };
}

test("both Mac source profiles pin only the translator year on initial and repeated GN", async (t) => {
  const { root, cef, dateFile, run } = await fixture(t);
  for (const mode of ["mac-arm", "mac-intel"]) {
    for (let i = 0; i < 2; i++) {
      const { stdout } = await run(mode);
      assert.deepEqual(stdout.trim().split(/\r?\n/), ["2026", "patcher"]);
      assert.equal(await readFile(dateFile, "utf8"), helper);
    }
  }
  assert.deepEqual(
    cefHookArguments(cef, root, true),
    cefHookArguments(cef, root),
  );
  assert.doesNotMatch(
    cefHookArguments(cef, root)[2],
    /version_manager|date_util/,
  );
});

test("Mac translator rejects a changed helper or wrong cwd and propagates generator failure", async (t) => {
  const { dateFile, run } = await fixture(t);
  await assert.rejects(
    run("mac-arm", { EXIT_CODE: "19" }),
    (error) => error.code === 19,
  );
  await assert.rejects(
    run("mac-intel", { WRONG_CWD: "1" }),
    /Unexpected CEF translator directory/,
  );
  for (const changed of [helper.replace("2011", "2012"), helper + "\n"]) {
    await writeFile(dateFile, changed);
    await assert.rejects(run("mac-arm"), /Unexpected CEF date helper/);
  }
});
