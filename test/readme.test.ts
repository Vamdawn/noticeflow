import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { createFeishu } from "../src/feishu.js";
import { inputSchema, statusSchema } from "../src/submit.js";
import { createWecom } from "../src/wecom.js";

const config = loadConfig(fileURLToPath(new URL("../config.example.yaml", import.meta.url)));
const channels = {
  "wecom-webhook": createWecom(),
  "feishu-webhook": createFeishu(),
};

for (const file of ["README.md", "README.zh-CN.md"]) {
  const doc = readFileSync(new URL("../" + file, import.meta.url), "utf8");

  test(file + " uses the same release for the image and example config", () => {
    const image = doc.match(/IMAGE=ghcr\.io\/vamdawn\/noticeflow:(\d+\.\d+\.\d+)\b/);
    assert.ok(image);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(image[1], pkg.version);
    assert.ok(doc.includes(`https://raw.githubusercontent.com/Vamdawn/noticeflow/refs/tags/noticeflow@${image[1]}/config.example.yaml`));
  });

  test(file + " submission example renders for every sample target without sending", () => {
    const example = doc.match(/```json\n([\s\S]*?)\n```/);
    assert.ok(example, "Provide JSON arguments for submit_notification");
    const input = inputSchema.parse(JSON.parse(example[1]));
    assert.ok(input.requestId);
    const topic = config.topics[input.topic];
    assert.ok(topic, "Document a topic defined in config.example.yaml");
    for (const name of topic.targets) {
      const target = config.targets[name];
      const plan = channels[target.channel].prepare(input, target);
      assert.equal(plan.channel, target.channel);
    }
  });
}

for (const file of ["notifications.md", "notifications.zh-CN.md"]) {
  test(file + " shows a valid submission and matching timeout lookup", () => {
    const doc = readFileSync(new URL("../docs/" + file, import.meta.url), "utf8");
    const examples = [...doc.matchAll(/```json\n([\s\S]*?)\n```/g)];
    assert.equal(examples.length, 2);
    const input = inputSchema.parse(JSON.parse(examples[0][1]));
    assert.ok(input.requestId);
    assert.ok(config.topics[input.topic]);
    assert.deepEqual(statusSchema.parse(JSON.parse(examples[1][1])), { requestId: input.requestId });
  });
}
