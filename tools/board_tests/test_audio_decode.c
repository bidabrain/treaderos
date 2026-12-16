// tos_audio 的文件解码（tos_audio_dec.c + minimp3）：WAV 转采样率、混声道、时长、跳转；手工拼的 MP3 帧（ID3v2、
// ID3v1、Xing 头）找帧、时长、跳转；坏文件报错。/ tos_audio file decoding (tos_audio_dec.c + minimp3): WAV rate
// conversion, channel mixing, length and seeking; hand-built MP3 frames (ID3v2, ID3v1, a Xing header) for frame
// finding, length and seeking; damaged files report errors.
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wsign-compare"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wimplicit-fallthrough"
#include "../../components/tos_audio/tos_audio_mp3.c"
#pragma GCC diagnostic pop
#include "../../components/tos_audio/tos_audio_dec.c"

static const char* DIR = "build/board-tests";

static void put16(FILE* f, int v) { fputc(v & 255, f); fputc((v >> 8) & 255, f); }
static void put32(FILE* f, long v) { put16(f, (int)(v & 0xFFFF)); put16(f, (int)((v >> 16) & 0xFFFF)); }

// 正弦波 WAV：左声道 hz，右声道一样（或反相，测混声道）。/ A sine WAV: left at hz, right the same (or inverted, to
// test mixing).
static void write_wav(const char* path, int rate, int channels, int bits, int hz, int ms, bool invert_right) {
    FILE* f = fopen(path, "wb");
    assert(f);
    const long frames = (long)rate * ms / 1000, data = frames * channels * (bits / 8);
    fwrite("RIFF", 1, 4, f); put32(f, 36 + data); fwrite("WAVE", 1, 4, f);
    fwrite("LIST", 1, 4, f); put32(f, 4); fwrite("INFO", 1, 4, f);   // 先放一个别的块 / Another chunk first
    fwrite("fmt ", 1, 4, f); put32(f, 16); put16(f, 1); put16(f, channels); put32(f, rate);
    put32(f, (long)rate * channels * bits / 8); put16(f, channels * bits / 8); put16(f, bits);
    fwrite("data", 1, 4, f); put32(f, data);
    for (long i = 0; i < frames; i++) {
        const double s = sin(2 * 3.14159265358979 * hz * i / rate) * 0.5;
        for (int c = 0; c < channels; c++) {
            const double v = c == 1 && invert_right ? -s : s;
            if (bits == 16) put16(f, (int)lrint(v * 32767));
            else fputc((int)lrint(v * 127) + 128, f);
        }
    }
    fclose(f);
}

static int decode_all(tos_audio_dec_t* d, int16_t* out, int cap) {
    int n = 0, r;
    while ((r = tos_audio_dec_read(d, out + n, cap - n > 333 ? 333 : cap - n)) > 0) n += r;
    assert(r == 0);
    return n;
}

static double rms(const int16_t* s, int from, int to) {
    double sum = 0;
    for (int i = from; i < to; i++) sum += (double)s[i] * s[i];
    return sqrt(sum / (to - from));
}

// 过零次数估频率。/ Estimate frequency from zero crossings.
static double freq(const int16_t* s, int from, int to, int rate) {
    int z = 0;
    for (int i = from + 1; i < to; i++) if ((s[i - 1] < 0) != (s[i] < 0)) z++;
    return z / 2.0 * rate / (to - from);
}

static void test_wav(void) {
    static int16_t out[200000];
    char path[256];
    // 44.1 kHz 立体声 → 16 kHz 单声道：长度、频率、音量都对。/ 44.1 kHz stereo → 16 kHz mono: length, pitch, level.
    snprintf(path, sizeof(path), "%s/tone44.wav", DIR);
    write_wav(path, 44100, 2, 16, 440, 2000, false);
    int err = 99;
    tos_audio_dec_t* d = tos_audio_dec_open(path, 16000, &err);
    assert(d && err == TOS_AUDIO_DEC_OK);
    assert(tos_audio_dec_source_rate(d) == 44100 && tos_audio_dec_source_channels(d) == 2);
    assert(tos_audio_dec_duration_ms(d) == 2000);
    int n = decode_all(d, out, 200000);
    assert(abs(n - 32000) <= 2);
    const double f = freq(out, 1000, 31000, 16000), level = rms(out, 1000, 31000);
    assert(fabs(f - 440) < 3);
    assert(fabs(level - 0.5 * 32767 / sqrt(2)) < 300);
    // 跳到 1.5 秒：剩下大约 0.5 秒。/ Seek to 1.5 s: about 0.5 s is left.
    assert(tos_audio_dec_seek(d, 1500) == 1500);
    n = decode_all(d, out, 200000);
    assert(abs(n - 8000) <= 2);
    tos_audio_dec_close(d);

    // 反相的左右声道混成单声道是静音。/ Inverted left and right mix to silence.
    snprintf(path, sizeof(path), "%s/cancel.wav", DIR);
    write_wav(path, 22050, 2, 16, 300, 500, true);
    d = tos_audio_dec_open(path, 16000, &err);
    assert(d);
    n = decode_all(d, out, 200000);
    assert(abs(n - 8000) <= 2 && rms(out, 0, n) < 2);
    tos_audio_dec_close(d);

    // 采样率一样：原样输出。/ Same rate: passed through as is.
    snprintf(path, sizeof(path), "%s/tone16.wav", DIR);
    write_wav(path, 16000, 1, 16, 1000, 250, false);
    d = tos_audio_dec_open(path, 16000, &err);
    assert(d);
    n = decode_all(d, out, 200000);
    assert(n == 4000);
    assert(out[4] == (int16_t)lrint(sin(2 * 3.14159265358979 * 1000 * 4 / 16000) * 0.5 * 32767));
    tos_audio_dec_close(d);

    // 8 位、升采样（8 kHz → 16 kHz）。/ 8-bit and upsampling (8 kHz → 16 kHz).
    snprintf(path, sizeof(path), "%s/tone8.wav", DIR);
    write_wav(path, 8000, 1, 8, 500, 1000, false);
    d = tos_audio_dec_open(path, 16000, &err);
    assert(d);
    n = decode_all(d, out, 200000);
    assert(abs(n - 16000) <= 2 && fabs(freq(out, 500, 15500, 16000) - 500) < 3);
    tos_audio_dec_close(d);
}

// MPEG-1 Layer III、44.1 kHz、128 kbps、立体声、不带校验的静音帧（边信息全 0，解出来是静音）。/ A silent MPEG-1
// Layer III frame at 44.1 kHz, 128 kbps, stereo, no CRC (all-zero side information decodes to silence).
static void put_frame(FILE* f, const char* xing, unsigned frames) {
    uint8_t fr[417] = {0xFF, 0xFB, 0x90, 0x00};
    if (xing) {
        memcpy(fr + 36, xing, 4);
        fr[43] = 1;                 // 只有帧数 / Frame count only
        fr[44] = (uint8_t)(frames >> 24);
        fr[45] = (uint8_t)(frames >> 16);
        fr[46] = (uint8_t)(frames >> 8);
        fr[47] = (uint8_t)frames;
    }
    fwrite(fr, 1, sizeof(fr), f);
}

static void write_mp3(const char* path, int frames, bool tags, bool xing) {
    FILE* f = fopen(path, "wb");
    assert(f);
    if (tags) {
        // ID3v2，正文 300 字节，里面有像帧头的字节（不能当成音频）。/ ID3v2 with a 300-byte body containing bytes that
        // look like a frame header (which must not be taken for audio).
        const uint8_t h[10] = {'I', 'D', '3', 3, 0, 0, 0, 0, 2, 44};
        fwrite(h, 1, 10, f);
        uint8_t body[300] = {0};
        body[50] = 0xFF;
        body[51] = 0xFB;
        fwrite(body, 1, sizeof(body), f);
    }
    if (xing) put_frame(f, "Info", (unsigned)frames);
    for (int i = 0; i < frames; i++) put_frame(f, NULL, 0);
    if (tags) {
        uint8_t v1[128] = {'T', 'A', 'G'};
        fwrite(v1, 1, sizeof(v1), f);
    }
    fclose(f);
}

static void test_mp3(void) {
    static int16_t out[400000];
    char path[256];
    int err = 99;
    // 200 帧、带标签：时长按码率估（200 × 417 字节 × 8 / 128 kbps）。/ 200 frames with tags: the length is estimated
    // from the bitrate (200 × 417 bytes × 8 / 128 kbps).
    snprintf(path, sizeof(path), "%s/silence.mp3", DIR);
    write_mp3(path, 200, true, false);
    tos_audio_dec_t* d = tos_audio_dec_open(path, 16000, &err);
    assert(d && err == TOS_AUDIO_DEC_OK);
    assert(tos_audio_dec_source_rate(d) == 44100 && tos_audio_dec_source_channels(d) == 2);
    assert(tos_audio_dec_duration_ms(d) == 200 * 417 * 8 / 128);
    int n = decode_all(d, out, 400000);
    // minimp3 头一帧要确认同步，可能少解一两帧。/ minimp3 confirms sync on the first frame and may skip one or two.
    const int want = (int)(200LL * 1152 * 16000 / 44100);
    assert(n <= want + 2 && n >= want - 2 * 1152 * 16000 / 44100 - 2);
    for (int i = 0; i < n; i++) assert(out[i] == 0);
    // 跳到一半：剩下大约一半。/ Seek halfway: about half is left.
    const uint32_t half = tos_audio_dec_duration_ms(d) / 2;
    assert(tos_audio_dec_seek(d, half) == half);
    n = decode_all(d, out, 400000);
    assert(abs(n - want / 2) < 3 * 1152 * 16000 / 44100);
    // 跳过头：停在末尾，什么也没有。/ Seek past the end: clamped to the end, nothing left.
    assert(tos_audio_dec_seek(d, 999999) == tos_audio_dec_duration_ms(d));
    assert(tos_audio_dec_read(d, out, 1000) == 0);
    tos_audio_dec_close(d);

    // Xing（Info）头：时长按帧数算，精确。/ A Xing (Info) header: the length comes from the frame count, exactly.
    snprintf(path, sizeof(path), "%s/xing.mp3", DIR);
    write_mp3(path, 100, false, true);
    d = tos_audio_dec_open(path, 16000, &err);
    assert(d);
    assert(tos_audio_dec_duration_ms(d) == (uint32_t)(100ULL * 1152 * 1000 / 44100));
    n = decode_all(d, out, 400000);
    assert(n > 0);
    tos_audio_dec_close(d);
}

static void test_errors(void) {
    char path[256];
    int err = 0;
    assert(!tos_audio_dec_open("build/board-tests/no-such-file.mp3", 16000, &err) && err == TOS_AUDIO_DEC_ERR_IO);
    // 不是音频的文件。/ A file that is not audio.
    snprintf(path, sizeof(path), "%s/junk.mp3", DIR);
    FILE* f = fopen(path, "wb");
    for (int i = 0; i < 70000; i++) fputc((i * 7919) & 0x7F, f);
    fclose(f);
    assert(!tos_audio_dec_open(path, 16000, &err) && err == TOS_AUDIO_DEC_ERR_FORMAT);
    // 不支持的 WAV（32 位浮点）。/ An unsupported WAV (32-bit float).
    snprintf(path, sizeof(path), "%s/float.wav", DIR);
    f = fopen(path, "wb");
    fwrite("RIFF", 1, 4, f); put32(f, 36); fwrite("WAVE", 1, 4, f);
    fwrite("fmt ", 1, 4, f); put32(f, 16); put16(f, 3); put16(f, 1); put32(f, 16000); put32(f, 64000); put16(f, 4);
    put16(f, 32); fwrite("data", 1, 4, f); put32(f, 0);
    fclose(f);
    assert(!tos_audio_dec_open(path, 16000, &err) && err == TOS_AUDIO_DEC_ERR_FORMAT);
}

int main(void) {
    test_wav();
    test_mp3();
    test_errors();
    return 0;
}
