// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 系统界面图集（TOS_GALLERY=1）：别的测试没截到的设置页、每种积木、键盘各种布局、关机 / 锁屏这类整屏画面，给界面设计
// 参考。/ The system UI gallery (TOS_GALLERY=1): the settings pages other tests do not shoot, every block, all keyboard
// layouts and full-screen faces such as power-off and lock, for UI design work.

static void gal_app(const char* name, const char* body_js) {
    static char code[24000];
    static const char* const HEAD =
        "let v={};function draw(){const P=page();ui.render(P);}\n";
    snprintf(code, sizeof(code), "%s%s\ndraw();", HEAD, body_js);
    static const int scales[] = {100, 115, 130};
    for (int i = 0; i < 3; i++) {
        tos_ui_set_scale(scales[i]);
        tos_js_app_t app = {"demo.gallery", "图集", code, 1024 * 1024, NULL};
        tos_js_set_catalog(&app, 1);
        check(name, tos_js_start(&app));
        pump();
        for (int k = 0; k < 3; k++) settle_net();
        const int pages = tos_ui_pages();
        for (int p = 0; p < pages && p < 4; p++) {
            char out[96];
            if (p) tos_ui_turn(1);
            tos_ui_redraw(TOS_REFRESH_GC16);
            snprintf(out, sizeof(out), "gal_%s%s_%d", name, p ? (char[]){'_', 'p', (char)('1' + p), 0} : "", scales[i]);
            shot(out);
        }
        tos_js_stop();
    }
    tos_ui_set_scale(100);
}

static void gal_pages(const char* name) {
    while (tos_ui_page() > 0) tos_ui_turn(-1);
    const int pages = tos_ui_pages();
    for (int p = 0; p < pages && p < 5; p++) {
        char out[96];
        if (p) tos_ui_turn(1);
        snprintf(out, sizeof(out), p ? "gal_%s_p%d" : "gal_%s", name, p + 1);
        shot(out);
    }
}

// 从设置首页点进一页，截所有分页。/ Tap into a page from the settings home and shoot all of its pages.
static void gal_set(const char* row, const char* name) {
    launcher();
    tap_text("设置");
    tap_find(row);
    storage_wait();
    gal_pages(name);
}

// 和 main/tos_main.c 的 system_face、draw_lock_face 同样的步骤。/ The same steps as system_face and draw_lock_face in
// main/tos_main.c.
static void gal_face(const char* name, const char* a, const char* b) {
    tos_ui_draw_face(a, b);
    shot(name);
}
static void gal_lock(const char* name, const char* wallpaper, bool tarot, const char* hint) {
    memset(host_fb(), 0xFF, W * H / 2);
    const bool pic = tos_ui_draw_wallpaper(wallpaper);
    tarot = tarot && tos_ui_tarot_today();
    if (tarot) tos_ui_draw_tarot(H - 140);
    if (!pic) tos_ui_draw_lock_text(tarot ? H / 4 - 60 : H / 2 - 60, 56, "TreaderOS", false);
    if (hint) tos_ui_draw_lock_text(pic || tarot ? H - 96 : H / 2 + 40, 30, hint, pic);
    shot(name);
}
static bool gal_sound_ready(void) { return true; }
static bool gal_sound_play(const uint16_t* n, int c) { return true; }
static void gal_sound_stop(void) {}
static void gal_sound_volume(int l) {}

static int gallery(const tos_js_app_t* builtin) {
    const tos_status_t st = {.battery = 82, .clock = "09:41", .net = "Home-WiFi"};
    tos_ui_set_status(&st);
    ttf_set_base_weight(500);

    /* 积木 / Blocks */
    gal_app("block_list",
        "function page(){return {title:'列表积木',back:true,body:["
        "{type:'section',text:'section 小标题 · row 列表行'},"
        "{type:'row',text:'只有标题'},{type:'row',text:'标题和值',value:'右边的值'},"
        "{type:'row',text:'能点进去',chevron:true,onTap(){}},{type:'row',text:'带说明',sub:'下面一行灰色小字',value:'值',chevron:true,onTap(){}},"
        "{type:'row',text:'勾选：选中',check:true,onTap(){}},{type:'row',text:'勾选：没选',check:false,onTap(){}},"
        "{type:'row',icon:'gear',text:'带图标',sub:'设置页用的样式',chevron:true,onTap(){}},"
        "{type:'row',icon:'wifi',text:'图标加胶囊',sub:'右边小胶囊',pill:'下载',onTap(){}},"
        "{type:'divider'},{type:'toggle',text:'toggle 开关：开',value:true,onChange(){}},"
        "{type:'toggle',text:'toggle 开关：关',value:false,onChange(){}},"
        "{type:'row',text:'很长的标题会怎么折行或截断：这是一段特别特别特别长的标题文字',value:'值',chevron:true,onTap(){}}]};}");
    gal_app("block_controls",
        "function page(){return {title:'按钮和输入',back:true,body:["
        "{type:'section',text:'button 按钮'},{type:'button',text:'普通按钮',onTap(){}},{type:'button',text:'主要按钮 primary',primary:true,onTap(){}},"
        "{type:'button',text:'不能点 disabled',disabled:true,onTap(){}},"
        "{type:'stack',items:[{type:'button',text:'并排一',onTap(){}},{type:'button',text:'并排二',primary:true,onTap(){}}]},"
        "{type:'section',text:'input 输入框'},{type:'input',text:'书名',value:'三体',onSubmit(){}},{type:'input',text:'搜索',placeholder:'输入书名或作者',onSubmit(){}},"
        "{type:'section',text:'progress 进度条'},{type:'progress',text:'正在下载',value:42},{type:'progress',text:'完成',value:100},"
        "{type:'section',text:'tabs 胶囊选择'},{type:'tabs',items:['推荐','关注','最新'],value:0,onChange(){}},"
        "{type:'tabs',items:['玄幻','都市','历史','科幻','悬疑','武侠','言情','军事','游戏','体育','轻小说','现实','短篇','其他'],value:3,onChange(){}}]};}");
    gal_app("block_text",
        "function page(){const p='　　汪淼觉得，来找他的这四个人是一个奇怪的组合：两名警察和两名军人，如果那两个军人是武警还算正常，但这是两名陆军军官。';"
        "return {title:'文字积木',back:true,body:[{type:'text',style:'heading',text:'heading 章名'},{type:'text',text:p},{type:'text',text:p},"
        "{type:'divider'},{type:'text',style:'heading',text:'English heading'},{type:'text',text:'Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do.'},"
        "{type:'spacer',height:30},{type:'text',text:'上面是 spacer 空白。日本語の文章も、한국어 문장도 표시됩니다。'}]};}");
    gal_app("block_grid",
        "function page(){const n=['三体','流浪地球','红楼梦','西游记','聊斋志异','A Tale of Two Cities','老残游记','镜花缘','儒林外史'];"
        "return {title:'grid 封面网格',back:true,body:[{type:'grid',cells:n.map((t,i)=>({text:t,badge:i%3?undefined:'读完',onTap(){}}))}],"
        "dock:[{text:'刷新',icon:'refresh',onTap(){}},{text:'搜索',icon:'search',onTap(){}},{text:'列表',icon:'list',disabled:true,onTap(){}}]};}");
    gal_app("block_post",
        "function page(){const t='早上在公园读完了最后三章。墨水屏在太阳底下反而更清楚，坐了一个多小时眼睛也不累。';"
        "return {title:'post 帖子卡片',back:true,body:["
        "{type:'post',author:'林间小路',meta:'2 小时前 · 杭州',text:t+t,lines:4,avatar:true,foot:'赞 128 · 评论 32',onTap(){}},"
        "{type:'post',author:'阿树',meta:'昨天 21:08',text:t,avatar:true,dot:true,foot:'赞 9',onTap(){}},"
        "{type:'post',author:'没有头像',meta:'3 天前',text:'一句话的帖子。',foot:'评论 2',onTap(){}}]};}");
    gal_app("block_misc",
        "function page(){return {title:'其他积木',back:true,body:[{type:'tarot'},{type:'section',text:'qr 二维码'},{type:'qr',value:'https://example.com',size:220},"
        "{type:'section',text:'canvas 画布'},{type:'canvas',width:620,height:220,ops:[...Array(16).keys()].map(i=>({rect:[i*38,0,36,60],gray:i})).concat(["
        "{rect:[0,80,140,110],stroke:0,width:3,radius:16},{rect:[160,80,140,110],pattern:'dots',gray:0},{rect:[320,80,140,110],pattern:'lines',gray:0},"
        "{rect:[480,80,140,110],gray:12,radius:24},{text:'文字',px:512,py:118,size:36,gray:0}])}]};}");
    gal_app("block_apps",
        "function page(){const I=['book','comic','scroll','picture','wifi','gear','apps','check','plus','bubble','heart','tomato','quote','download','app','folder',"
        "'search','refresh','trash','store','list','grid','server','display','lock','info','clock','globe','sound','bluetooth','light','light_on','cellular','cellular_on'];"
        "return {title:'apps 图标和全部内置图形',body:[{type:'apps',items:I.map(i=>({text:i,icon:i,onTap(){}}))}],"
        "dock:[{text:'一',icon:'wifi',onTap(){}},{text:'二',icon:'light',onTap(){}},{text:'三',icon:'apps',onTap(){}},{text:'四',icon:'bluetooth',onTap(){}},{text:'五',icon:'gear',onTap(){}}]};}");
    for (int n = 1; n <= 3; n++) {
        char js[900], name[32];
        snprintf(js, sizeof(js), "function page(){return {title:'确认框',back:true,body:[{type:'row',text:'下面的页面',value:'点不到'}],"
            "dialog:{title:'要删除这本书吗？',text:'删掉以后找不回来，阅读进度也会一起删掉。',buttons:[%s]}};}",
            n == 1 ? "{text:'知道了',primary:true,onTap(){}}"
            : n == 2 ? "{text:'取消',onTap(){}},{text:'删除',primary:true,onTap(){}}"
                     : "{text:'取消',onTap(){}},{text:'删除',onTap(){}},{text:'设为壁纸',primary:true,onTap(){}}");
        snprintf(name, sizeof(name), "dialog_%d", n);
        gal_app(name, js);
    }
    {
        // 按下时的样子、提示条。/ Pressed looks and the toast.
        tos_js_app_t app = {"demo.gallery", "图集",
            "ui.render({title:'按下和提示',back:true,body:[{type:'row',text:'按住的行',chevron:true,onTap(){}},{type:'button',text:'按住的按钮',onTap(){}},"
            "{type:'button',text:'主要按钮',primary:true,onTap(){}}],dock:[{text:'底栏',icon:'gear',onTap(){}},{text:'搜索',icon:'search',onTap(){}}]});", 512 * 1024, NULL};
        tos_js_set_catalog(&app, 1);
        tos_js_start(&app);
        pump();
        const char* what[] = {"按住的行", "按住的按钮", "主要按钮"};
        for (int i = 0; i < 3; i++) {
            int x, y;
            char name[32];
            tos_present_t out;
            if (!tos_ui_find_text(what[i], &x, &y)) continue;
            tos_ui_press(x, y);
            snprintf(name, sizeof(name), "gal_pressed_%d", i + 1);
            shot(name);
            tos_ui_release(false, &out);
        }
        tos_ui_toast("音量 中");
        shot("gal_toast");
        tos_js_stop();
    }

    /* 键盘 / Keyboard */
    static const int kscales[] = {100, 115, 130};
    for (int i = 0; i < 3; i++) {
        char name[64];
        tos_ui_set_scale(kscales[i]);
        tos_ui_kbd_open("搜索", "", "输入书名或作者", true);
#define KSHOT(n) (snprintf(name, sizeof(name), "gal_kbd_" n "_%d", kscales[i]), shot(name))
        KSHOT("first");
        type_keys("yuedu");
        KSHOT("pinyin_candidates");
        tos_ui_kbd_cancel();
        tos_ui_kbd_reset();
        // 底行：最左是“123 / 返回字母”，第二个是语言键，挨个切。/ Bottom row: the leftmost key is 123 / back to
        // letters, the second one the language key; step through the layouts.
        tos_ui_kbd_open("搜索", "", "输入书名或作者", true);
        int sx = 0, sy = 0;
        tos_ui_kbd_key(' ', &sx, &sy);
        const int x_mode = W / 10, x_lang = W * 3 / 10;
        tap_xy(x_lang, sy);
        KSHOT("layout2");
        tap_xy(x_lang, sy);
        KSHOT("layout3");
        tap_xy(x_mode, sy);
        KSHOT("symbols");
        tos_ui_kbd_cancel();
        tos_ui_kbd_reset();
        tos_ui_kbd_open("网址", "https://", "", false);
        KSHOT("english");
        tos_ui_kbd_cancel();
#undef KSHOT
    }
    tos_ui_set_scale(100);
    tos_ui_kbd_reset();

    /* 设置 / Settings */
    tos_js_set_catalog(builtin, 1);
    tos_js_set_frontlight(test_light_get, test_light_set);
    tos_js_set_sound(gal_sound_ready, gal_sound_play, gal_sound_stop, gal_sound_volume);
    tos_js_set_storage(storage_state, storage_space, 0);
    tos_js_set_device("Metalio E-Ink4-Plus", true);
    g_net_cell.hardware = 1;
    for (int i = 0; i < 3; i++) {
        char name[48];
        tos_ui_set_scale(kscales[i]);
        launcher();
        tap_text("设置");
        snprintf(name, sizeof(name), "settings_%d", kscales[i]);
        gal_pages(name);
    }
    tos_ui_set_scale(100);
    gal_set("宿主", "set_host");
    gal_set("显示", "set_display");
    gal_set("睡眠与锁屏", "set_sleep");
    gal_set("时间与时区", "set_time");
    tap_find("时区");
    gal_pages("set_timezone");
    gal_set("声音", "set_sound");
    gal_set("语言", "set_lang");
    gal_set("移动网络", "set_cellular");
    gal_set("存储", "set_storage");
    gal_set("关于 TreaderOS", "set_about");
    {
        tos_net_config_t cfg = {.lock_idle = -1, .lock_mode = -1, .time_auto = 1};
        tos_net_configure(&cfg);
        gal_set("时间与时区", "set_time_manual_row");
        tap_find("手动设置时间");
        gal_pages("set_time_manual");
        cfg.time_auto = 2;
        tos_net_configure(&cfg);
    }
    launcher();
    g_net_cell.hardware = 0;

    /* 整屏画面 / Full-screen faces */
    tos_js_stop();
    gal_face("gal_face_restarting", "TreaderOS", T("正在重启…"));
    gal_face("gal_face_power_off", T("已关机"), T("长按电源键约 1 秒开机"));
    gal_face("gal_face_formatting", T("正在格式化 TF 卡…"), T("可能要一两分钟，别断电，别拔卡"));
    gal_face("gal_face_cannot_sleep", T("暂时无法休眠"), T("短按电源键返回桌面"));
    gal_lock("gal_lock_plain", "", false, NULL);
    gal_lock("gal_lock_plain_deep", "", false, T("深睡中 · 短按电源键开机"));
    gal_lock("gal_lock_tarot", "", true, NULL);
    gal_lock("gal_lock_tarot_deep", "", true, T("深睡中 · 短按电源键开机"));
    /* 阅读器和背景图，用真实文字和照片（要先跑 tools/promo/make_assets.py）/ The reader and picture backgrounds with real
       text and photos (needs tools/promo/make_assets.py first) */
    if (system("test -d build/promo/assets/pictures")) {
        printf("CHECK build/promo/assets missing: run python tools/promo/make_assets.py\n");
        s_bad++;
    } else {
        system("mkdir -p build/sdcard/pictures build/sdcard/books && cp -r build/promo/assets/pictures/. build/sdcard/pictures/"
               " && cp build/promo/assets/books/*.txt build/sdcard/books/");
        const char* book = "/sdcard/books/慢慢读.txt";
        tos_ui_read_open(book, 0, 0, 40, NULL);
        check("the gallery book opens", tos_ui_read_active());
        shot("gal_reader_page");
        tap_xy(W / 2, H / 2);
        shot("gal_reader_toolbar");
        tap_xy(104, 1152);
        shot("gal_reader_toc");
        tap_xy(200, 173);
        tap_xy(W / 2, H / 2);
        tap_xy(578, 1152);
        shot("gal_reader_typeset");
        tap_xy(582, 522);
        tos_ui_read_close();
        static const int px[] = {28, 36, 52, 64};
        for (int i = 0; i < 4; i++) {
            char name[40];
            tos_ui_read_open(book, 0, 0, px[i], NULL);
            snprintf(name, sizeof(name), "gal_reader_size_%d", px[i]);
            shot(name);
            tos_ui_read_close();
        }

        // 英文、最大的显示大小：工具栏和排版面板的字最长。/ English at the largest size: the longest toolbar and typesetting
        // labels.
        tos_lang_set(TOS_LANG_EN);
        for (int i = 0; i < 3; i += 2) {
            char name[40];
            const int sc = kscales[i], y = H - (210 - 146) * sc / 100;
            tos_ui_set_scale(sc);
            tos_ui_read_open(book, 0, 0, 40, NULL);
            tap_xy(W / 2, H / 2);
            snprintf(name, sizeof(name), "gal_reader_toolbar_en_%d", sc);
            shot(name);
            tap_xy(578, y);
            snprintf(name, sizeof(name), "gal_reader_typeset_en_%d", sc);
            shot(name);
            tos_ui_read_close();
        }
        tos_ui_set_scale(100);
        tos_lang_set(TOS_LANG_ZH);

        const char* apps[] = {"library.books-current.tpk", "library.comics-current.tpk", "library.pictures-current.tpk",
                              "library.todo-current.tpk", "library.files-current.tpk", "weather.now-current.tpk"};
        for (int i = 0; i < 6; i++) put_inbox(apps[i]);
        launcher();
        tap_text("知道了");
        for (int i = 0; i < 3; i++) {
            char name[40];
            tos_ui_set_scale(kscales[i]);
            launcher();
            snprintf(name, sizeof(name), "gal_home_%d", kscales[i]);
            shot(name);
        }
        tos_ui_set_scale(100);
        // 桌面今日塔罗开一下再关。/ The home tarot, switched on and back off.
        for (int on = 1; on >= 0; on--) {
            launcher();
            tap_text("设置");
            tap_find("显示");
            tap_find("桌面今日塔罗");
            launcher();
            if (on) shot("gal_home_tarot");
        }
        tap_text("设置");
        tap_find("显示");
        tap_find("锁屏壁纸");
        storage_wait();
        gal_pages("set_wallpaper");
        tos_js_stop();
        const char* pic = "/sdcard/pictures/旅行/05-mountain.jpg";
        check("the gallery wallpaper builds", tos_ui_wallpaper_build(pic));
        gal_lock("gal_lock_wallpaper", pic, false, NULL);
        gal_lock("gal_lock_wallpaper_deep", pic, false, T("深睡中 · 短按电源键开机"));
        gal_lock("gal_lock_wallpaper_loading", pic, false, T("正在载入…"));
        gal_lock("gal_lock_wallpaper_tarot", pic, true, T("深睡中 · 短按电源键开机"));
        const char* dpic = "/sdcard/pictures/旅行/01-lake.jpg";
        check("the gallery desktop builds", tos_ui_desktop_build(dpic));
        for (int f = 0; f < 3; f++) {
            char name[40];
            tos_net_config_t c = {.lock_idle = -1, .lock_mode = -1, .desktop = "旅行/01-lake.jpg", .desktop_fade = f + 1};
            tos_net_configure(&c);
            tos_ui_set_desktop(dpic, f);
            launcher();
            snprintf(name, sizeof(name), "gal_home_background_fade%d", f);
            shot(name);
        }
        tos_ui_set_desktop("", 1);
        tos_js_stop();
    }
    printf("gallery done, %d need a look\n", s_bad);
    return s_bad != 0;
}
