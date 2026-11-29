// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 你好服务器（设备端）：P4b 接上 remote.call 之前先显示说明。/ Hello server (device side): shows a note until P4b
// wires up remote.call.

ui.render({
  title: "你好服务器",
  back: true,
  body: [
    { type: "text", text: "这个应用的服务器部分装在宿主上。设备接上网络和 remote.call 以后，这里会显示服务器返回的问候和计数。" },
  ],
});
