// Read Pico battery level: rest-voltage table, load-dip rejection, fall-only display, charging and full.
#include <assert.h>
#include <stdio.h>
#include "../../boards/read-pico/components/board/pico_battery.c"

int main(void) {
    // Table points, clamps and interpolation.
    assert(pico_battery_rest_percent(4250) == 100);
    assert(pico_battery_rest_percent(4190) == 100);
    assert(pico_battery_rest_percent(3823) == 50);
    assert(pico_battery_rest_percent(3694) == 10);
    assert(pico_battery_rest_percent(3300) == 0);
    assert(pico_battery_rest_percent(3000) == 0);
    assert(pico_battery_rest_percent(3970) == 76);  // between 75 (3965) and 80 (3995)
    for (int mv = 3200; mv < 4300; mv++) assert(pico_battery_rest_percent(mv) <= pico_battery_rest_percent(mv + 1));

    // First reading sets the value directly.
    pico_battery_t s = {0};
    int64_t t = 0;
    assert(pico_battery_update(&s, 3995, false, false, t) == 80);

    // A refresh dip inside the window does not move the display.
    t += 60000;
    assert(pico_battery_update(&s, 3900, false, false, t) == 80);
    t += 60000;
    assert(pico_battery_update(&s, 3995, false, false, t) == 80);

    // Once only lower readings remain in the window, the value falls by at most half the gap at a time.
    int last = 80;
    for (int i = 0; i < 20; i++) {
        t += 60000;
        const int v = pico_battery_update(&s, 3823, false, false, t);
        assert(v <= last && v >= 50);
        last = v;
    }
    assert(last == 50);

    // A higher reading while discharging never raises the display.
    t += 60000;
    assert(pico_battery_update(&s, 4000, false, false, t) == 50);

    // After a long light sleep, stale samples are ignored: the fresh reading counts at once.
    t += 3 * 3600 * 1000LL;
    const int after_sleep = pico_battery_update(&s, 3794, false, false, t);
    assert(after_sleep < 50 && after_sleep >= 40);

    // Charging subtracts the lift, only rises, and caps at 99 until full.
    t += 60000;
    const int c1 = pico_battery_update(&s, 3995 + 80, true, false, t);
    assert(c1 == 80);
    t += 60000;
    assert(pico_battery_update(&s, 3900 + 80, true, false, t) == 80);
    t += 60000;
    assert(pico_battery_update(&s, 4300, true, false, t) == 99);
    t += 60000;
    assert(pico_battery_update(&s, 4200, false, true, t) == 100);

    // Unplugged: the relaxing voltage brings the value down gradually.
    t += 60000;
    const int u1 = pico_battery_update(&s, 4120, false, false, t);
    assert(u1 < 100 && u1 >= 93);

    printf("Read Pico rest-voltage table, dip rejection, fall-only display, charging and full passed\n");
    return 0;
}
