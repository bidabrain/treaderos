// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 你好服务器（服务器端）：演示设置、kv、资源和设备信息。/ Hello server (server side): settings, kv, blobs and device
// info.

export async function greet(ctx, { name }) {
  const s = ctx.settings();
  return { text: `${s.greeting}，${name || ctx.device.name}！`, hasToken: !!ctx.secret("token") };
}

// 服务器上记一个计数，所有设备共用。/ A counter kept on the server and shared by every device.
export async function counter(ctx, { add = 1 }) {
  const n = ((await ctx.kv.get("n")) || 0) + add;
  await ctx.kv.set("n", n);
  ctx.log("counter now", n);
  return { n };
}

// 把一段文字存成资源，返回引用；设备按引用再下载。/ Store text as a blob and return the reference the device downloads.
export async function note(ctx, { text }) {
  return { blob: await ctx.blob.put(Buffer.from(String(text || ""), "utf8"), "text/plain; charset=utf-8") };
}

// 没在 manifest 里声明，设备调不到。/ Not declared in the manifest, so devices cannot call it.
export async function secretAdmin() {
  return "should never be reachable";
}
