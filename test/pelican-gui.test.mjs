import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const guiHtml = fs.readFileSync(new URL("../src/gui.html", import.meta.url), "utf8");
const toastHtml = fs.readFileSync(new URL("../desktop/toast.html", import.meta.url), "utf8");

function startPelicanFromGui(intervalValue) {
  const source = guiHtml.slice(guiHtml.indexOf("async function hvStart("), guiHtml.indexOf("async function hvStop("));
  const sent = [];
  const values = { "#hvTimes": "5", "#hvInterval": intervalValue };
  const ctx = vm.createContext({
    $: (sel) => sel === "#hvInfinite" ? { checked: false }
      : sel === "#hvStart" ? { disabled: false }
      : { value: values[sel] ?? "" },
    document: { querySelector: () => ({ value: "none" }) },
    keyPost: async (_path, payload) => { sent.push(payload); return { ok: true }; },
    toast: () => {},
    hvStatus: async () => {},
  });
  vm.runInContext(source, ctx);
  return { run: () => ctx.hvStart(), sent };
}

test("pelican start from the GUI keeps an explicit zero interval", async () => {
  const { run, sent } = startPelicanFromGui("0");
  await run();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].intervalSec, 0);
});

test("pelican start from the GUI falls back to 30 only when the field is empty", async () => {
  const { run, sent } = startPelicanFromGui("");
  await run();
  assert.equal(sent.at(-1).intervalSec, 30);
});

test("toast pelican start does not coerce a zero interval back to the default", () => {
  assert.doesNotMatch(toastHtml, /pelForm\.intervalSec\s*\|\|\s*30/);
  assert.match(toastHtml, /intervalSec:Number\(pelForm\.intervalSec\)/);
});
