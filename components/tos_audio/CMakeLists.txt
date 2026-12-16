# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# 系统音频播放（0.0.38 起）：从卡上解 MP3 / WAV，转成板子的采样率，写给板子的 PCM 输出（由 main 交进来）。MP3 解码用
# minimp3（CC0，vendor/minimp3）。/ System audio playback (0.0.38+): decodes MP3 / WAV from the card, converts to the
# board's rate and writes to the board's PCM output (handed in by main). MP3 decoding uses minimp3 (CC0,
# vendor/minimp3).
idf_component_register(
    SRCS
        "tos_audio.c"
        "tos_audio_dec.c"
        "tos_audio_mp3.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "."
    PRIV_REQUIRES freertos heap log
)
# minimp3 是第三方代码：不改它，关掉它的警告；解码热路径用 -O2。/ minimp3 is third-party code: left unchanged with
# its warnings off; the decoding hot path is built with -O2.
set_source_files_properties("tos_audio_mp3.c" PROPERTIES COMPILE_OPTIONS "-w;-O2")
