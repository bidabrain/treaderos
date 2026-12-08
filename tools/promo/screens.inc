// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 中文：tools/render/apps.c 的 TOS_PROMO 模式：把 build/promo/assets 的演示内容（先跑 tools/promo/make_assets.py）放上卡，
// 装几个不点名平台的通用应用，用设备同一份渲染层画出宣传片要的页面，存成 app_promo_*.png。
// English: TOS_PROMO mode of tools/render/apps.c: puts the demo content from build/promo/assets (run
// tools/promo/make_assets.py first) on the card, installs a few generic apps that name no platform, draws the pages the
// promo needs with the device's own renderer and saves them as app_promo_*.png.

// 一页演示页面：在 tools/promo/screens.js 前面加 SCREEN，当内置应用跑一次。/ One demo page: screens.js with SCREEN
// prepended, run once as a built-in app.
static void promo_page(const char* screen, const char* name) {
    // 每页一块新内存、不放：内置应用的字节码按源码的地址和长度认，复用同一块（SCREEN 名字又一样长）会跑成上一页。
    // A fresh buffer per page, never freed: built-in bytecode is matched by the source's address and length, so reusing
    // one buffer (with SCREEN names of equal length) would run the previous page.
    char* src = slurp("tools/promo/screens.js");
    if (!src) { check("tools/promo/screens.js readable", false); return; }
    const size_t cap = strlen(src) + 64;
    char* code = malloc(cap);
    snprintf(code, cap, "const SCREEN = \"%s\";\n%s", screen, src);
    free(src);
    // 每页一个应用 id，数据从 promo.demo 复制一份。/ One app id per page, with the data copied from promo.demo.
    static char id[64], cmd[512];
    snprintf(id, sizeof(id), "promo.%s", screen);
    snprintf(cmd, sizeof(cmd), "rm -rf " ROOT "/%s && cp -r " ROOT "/promo.demo " ROOT "/%s", id, id);
    system(cmd);
    tos_js_app_t app = {id, "演示", code, 1024 * 1024, NULL};
    tos_js_set_catalog(&app, 1);
    check(name, tos_js_start(&app));
    pump();
    for (int i = 0; i < 3; i++) settle_net();
    shot(name);
    tos_js_stop();
    if (tos_ui_read_active()) tos_ui_read_close();
}

static int promo_screens(const tos_js_app_t* builtin) {
    if (system("test -d build/promo/assets/pictures")) {
        printf("CHECK build/promo/assets missing: run python tools/promo/make_assets.py\n");
        return 1;
    }
    system("rm -rf build/sdcard/books build/sdcard/comics build/sdcard/pictures && mkdir -p build/sdcard/books build/sdcard/comics build/sdcard/pictures"
           " && cp -r build/promo/assets/pictures/. build/sdcard/pictures/ && cp -r build/promo/assets/comics/. build/sdcard/comics/"
           " && cp build/promo/assets/books/*.txt build/sdcard/books/");
    // 演示应用的数据：动态和资讯的图、书封面、示例文章。/ The demo app's data: feed pictures, covers, the sample essay.
    system("mkdir -p " ROOT "/promo.demo/data && cp -r build/promo/assets/feed build/promo/assets/covers " ROOT "/promo.demo/data/"
           " && cp build/promo/assets/books/*.txt " ROOT "/promo.demo/data/");
    write_text("/sdcard/books/西游记.txt", "第一回 灵根育孕源流出 心性修持大道生\n\n诗曰：混沌未分天地乱，茫茫渺渺无人见。\n");
    write_text("/sdcard/books/聊斋志异.txt", "聊斋志异\n\n考城隍\n\n予姊丈之祖宋公，讳焘，邑廪生。\n");
    write_text("/sdcard/books/老残游记.txt", "老残游记\n\n第一回 土不制水历年成患 风能鼓浪到处可危\n");

    const char* apps[] = {"library.books-current.tpk", "library.comics-current.tpk", "library.pictures-current.tpk",
                          "library.todo-current.tpk", "library.files-current.tpk"};
    for (int i = 0; i < 5; i++) put_inbox(apps[i]);
    launcher();
    tap_text("知道了");
    // 桌面“应用”页：同步前后各一张（同步装上的是天气）。/ The launcher's 应用 page before and after a sync (the
    // sync brings the weather app).
    tap_text("应用");
    shot("promo_apps_before");
    // 同步装上以后桌面会弹“刚才安装”，正好拿来当同步后的画面。/ After the sync installs it the launcher shows
    // 刚才安装, which serves as the after-sync picture.
    put_inbox("weather.now-current.tpk");
    launcher();
    shot("promo_apps_after");
    tap_text("知道了");
    shot("promo_home");

    // 书库：书架和阅读页。/ Library: the shelf and the reader.
    open_app("library.books");
    for (int i = 0; i < 4; i++) settle_net();
    shot("promo_shelf");
    tap_find("慢慢读");
    check("promo reader opens", tos_ui_read_active());
    if (tos_ui_read_active()) {
        shot("promo_reader");
        tos_ui_read_close();
    }

    // 漫画：书架、系列、一屏一页。/ Comics: the shelf, a series and one page per screen.
    launcher();
    open_app("library.comics");
    // 封面在后台按定时器做，等几轮。/ Covers are made on timers in the background: wait a few rounds.
    for (int i = 0; i < 10; i++) { usleep(80 * 1000); settle_net(); }
    shot("promo_comics");
    tap_find("山间来信");
    for (int i = 0; i < 4; i++) { usleep(60 * 1000); settle_net(); }
    shot("promo_comic_series");
    tap_find("第01话");
    settle_net();
    if (tos_ui_read_active()) {
        shot("promo_comic_page");
        tos_ui_turn(1);
        shot("promo_comic_page2");
        tos_ui_turn(1);
        shot("promo_comic_page3");
        tos_ui_read_close();
    }

    // 图库：相簿和照片。/ Pictures: albums and photos.
    launcher();
    open_app("library.pictures");
    for (int i = 0; i < 8; i++) { usleep(80 * 1000); settle_net(); }
    shot("promo_albums");
    tap_find("旅行");
    for (int i = 0; i < 8; i++) { usleep(80 * 1000); settle_net(); }
    shot("promo_album");

    // 演示页面。/ The demo pages.
    const char* pages[][2] = {{"feed", "promo_feed"}, {"post", "promo_post"}, {"news", "promo_news"},
                              {"store", "promo_store"}, {"detail", "promo_detail"}, {"reader_big", "promo_reader_big"},
                              {"hello", "promo_hello"}};
    for (int i = 0; i < 7; i++) promo_page(pages[i][0], pages[i][1]);
    tos_js_set_catalog(builtin, 1);
    // 卡上的演示内容收走，免得留给之后的测试。/ Clear the demo content off the card so later tests start clean.
    system("rm -rf build/sdcard/books build/sdcard/comics build/sdcard/pictures");
    printf("promo done: %d problems\n", s_bad);
    return s_bad ? 1 : 0;
}
