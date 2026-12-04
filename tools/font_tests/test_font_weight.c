// SPDX-License-Identifier: Apache-2.0
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "ttf_font.h"
#define W 684
#define H 160
static uint8_t fb[W*H/2],regular[sizeof(fb)],previous[sizeof(fb)];
void epd_draw_pixel(int x,int y,uint8_t color,uint8_t* dst) {
    assert(x>=0 && x<W && y>=0 && y<H);
    unsigned i=(unsigned)y*(W/2)+x/2;uint8_t v=color>>4;
    if(x&1)dst[i]=(dst[i]&15)|(v<<4);else dst[i]=(dst[i]&240)|v;
}
int epd_rotated_display_width(void){return W;}
int epd_rotated_display_height(void){return H;}
static unsigned render(int weight,int px) {
    memset(fb,255,sizeof(fb));ttf_set_base_weight(weight);
    ttf_draw_text_px(fb,20,90,px,"显示设置 H123",EPD_DRAW_ALIGN_LEFT,0,255);
    unsigned ink=0,gray=0;
    for(unsigned i=0;i<sizeof(fb);i++)for(int sh=0;sh<8;sh+=4) {
        unsigned value=(fb[i]>>sh)&15;ink+=15-value;gray+=value>0 && value<15;
    }
    assert(ink>0 && gray>0);return ink;
}
static unsigned pixel(const uint8_t* data,unsigned index) {
    return (data[index/2]>>((index&1)*4))&15;
}
static void gray_text(void) {
    render(500,32);memcpy(regular,fb,sizeof(fb));
    const uint8_t colors[][2]={{0x33,0xff},{0x11,0xff},{0x77,0xff},{0xcc,0x22},{0x80,0xf0}};
    for(unsigned pair=0;pair<sizeof(colors)/sizeof(*colors);pair++) {
        const uint8_t fg=colors[pair][0],bg=colors[pair][1];
        const unsigned low=(fg<bg?fg:bg)>>4,high=(fg>bg?fg:bg)>>4;
        memset(fb,(bg>>4)*17,sizeof(fb));
        ttf_draw_text_px(fb,20,90,32,"显示设置 H123",EPD_DRAW_ALIGN_LEFT,fg,bg);
        int gradient[16];for(int n=0;n<16;n++)gradient[n]=-1;
        for(unsigned p=0;p<W*H;p++) {
            unsigned cover=15-pixel(regular,p),value=pixel(fb,p);
            assert(value>=low && value<=high);
            if(gradient[cover]>=0)assert(gradient[cover]==(int)value);
            gradient[cover]=(int)value;
        }
        assert(gradient[0]==(bg>>4) && gradient[15]==(fg>>4));
        int last=gradient[0];
        for(int n=1;n<16;n++)if(gradient[n]>=0) {
            assert(fg<bg?gradient[n]<=last:gradient[n]>=last);last=gradient[n];
        }
    }
    memset(fb,255,sizeof(fb));
    ttf_draw_text_px_bw(fb,20,90,32,"显示设置 H123",EPD_DRAW_ALIGN_LEFT,0x80,0xf0);
    unsigned ink=0;for(unsigned p=0;p<W*H;p++) {
        unsigned v=pixel(fb,p);assert(v==8 || v==15);ink+=v==8;
    }
    assert(ink>0);
}
int main(int argc,char** argv) {
    assert(argc==4 && ttf_font_init()==ESP_OK);
    assert(ttf_font_open(argv[1])==ESP_OK);
    ttf_set_base_weight(700);memset(fb,255,sizeof(fb));
    const char* part="设置设置设置设置设置";
    ttf_draw_text_px(fb,20,90,32,"设置设置设置设置设置设置设置设置设置设置",EPD_DRAW_ALIGN_LEFT,0,255);
    memcpy(previous,fb,sizeof(fb));memset(fb,255,sizeof(fb));
    ttf_draw_text_px(fb,20,90,32,part,EPD_DRAW_ALIGN_LEFT,0,255);
    ttf_draw_text_px(fb,20+ttf_text_width_px(32,part),90,32,part,EPD_DRAW_ALIGN_LEFT,0,255);
    assert(memcmp(previous,fb,sizeof(fb))==0); // Measured pen position must match the actual draw.
    const int sizes[]={28,32,43};
    for(unsigned i=0;i<sizeof(sizes)/sizeof(*sizes);i++) {
        unsigned a=render(400,sizes[i]);memcpy(regular,fb,sizeof(fb));
        int width=ttf_text_width_px(sizes[i],"显示设置 H123");
        unsigned b=render(500,sizes[i]);
        assert(b>a && memcmp(regular,fb,sizeof(fb))!=0);
        unsigned c=render(600,sizes[i]),d=render(700,sizes[i]);
        assert(c>b && d>c);
        assert(ttf_text_width_px(sizes[i],"显示设置 H123")>=width);
        render(400,sizes[i]);assert(memcmp(regular,fb,sizeof(fb))==0);
    }
    gray_text();
    assert(ttf_font_open(argv[2])==ESP_OK);
    render(500,32);memcpy(previous,fb,sizeof(fb));
    render(700,32);assert(memcmp(previous,fb,sizeof(fb))==0); // Never fake-thin an intrinsically bold face.
    assert(ttf_font_open(argv[3])==ESP_OK);ttf_set_base_weight(700);
    assert(ttf_text_width_px(32,"HH")==0);
    memset(fb,255,sizeof(fb));ttf_draw_text_px(fb,20,90,32,"H",EPD_DRAW_ALIGN_LEFT,0,255);
    memcpy(previous,fb,sizeof(fb));
    memset(fb,255,sizeof(fb));
    ttf_draw_text_px(fb,20,90,32,"HH",EPD_DRAW_ALIGN_LEFT,0,255);
    assert(memcmp(previous,fb,sizeof(fb))==0); // Nonempty zero-advance marks must stay anchored.
    assert(ttf_font_open_builtin()==ESP_OK);
    render(500,32);memcpy(previous,fb,sizeof(fb));
    render(700,32);assert(memcmp(previous,fb,sizeof(fb))!=0); // Real variable weight still works.
    puts("Static/variable weights, metrics/cache and gray-text color monotonicity passed");
}
