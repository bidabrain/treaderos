// Failed hardware work must never become the committed difference baseline.
#include <assert.h>
#include <stdio.h>
#include "../../drivers/epdiy/src/epdiy.h"
#include "../../drivers/epdiy/src/highlevel.c"
static enum EpdDrawError result;
static bool ready=true;
static bool power_ready(void) { return ready; }
const EpdBoardDefinition* epd_current_board(void) { static const EpdBoardDefinition b={.power_ready=power_ready};return &b; }
int epd_width(void) { return 4; }
int epd_height(void) { return 2; }
enum EpdRotation epd_get_rotation(void) { return EPD_ROT_LANDSCAPE; }
const EpdDisplay_t* epd_get_display(void) { return NULL; }
EpdRect epd_full_screen(void) { return (EpdRect){0,0,4,2}; }
void epd_clear(void) {}
void epd_leading_skip_discard(void) {}
void epd_difference_column_range(EpdRect area, int* start, int* stop) { *start=0; *stop=4; }
EpdRect epd_difference_image_cropped(const uint8_t* to, const uint8_t* from, EpdRect area,
    uint8_t* diff, bool* lines, uint8_t* cols) {
    lines[0]=lines[1]=true; return epd_full_screen();
}
enum EpdDrawError epd_draw_base(EpdRect a, const uint8_t* d, EpdRect c, enum EpdDrawMode m,
    int t, const bool* l, const uint8_t* cols, const EpdWaveform* w) { return result; }
int main(void) {
    uint8_t front[4]={1,2,3,4}, back[4]={9,9,9,9}, diff[8], cols[2]; bool lines[2];
    EpdiyHighlevelState hl={.front_fb=front,.back_fb=back,.difference_fb=diff,.dirty_lines=lines,.dirty_columns=cols};
    result=EPD_DRAW_EMPTY_LINE_QUEUE;
    assert(epd_hl_update_screen_full(&hl,MODE_GC16,25) == result);
    assert(back[0]==9 && back[3]==9);
    assert(epd_hl_update_screen(&hl,MODE_GL16,25) == result);
    assert(back[0]==9 && back[3]==9);
    result=EPD_DRAW_SUCCESS;
    assert(epd_hl_update_screen_full(&hl,MODE_GC16,25) == result);
    assert(back[0]==1 && back[3]==4);
    memset(back,9,sizeof(back)); ready=false; result=EPD_DRAW_POWER_NOT_READY;
    assert(epd_hl_update_screen_from_white(&hl,MODE_GC16,25)==result);
    assert(back[0]==9 && back[3]==9);
    puts("Failed display work preserves committed baseline");
}
