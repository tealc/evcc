package tariff

import (
	"testing"
	"time"

	"github.com/evcc-io/evcc/meter/tibber"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestTibberInterval(t *testing.T) {
	at := func(h, m, s int) time.Time {
		return time.Date(2026, 1, 15, h, m, s, 0, time.UTC)
	}

	tc := []struct {
		name        string
		now         time.Time
		hasTomorrow bool
		want        time.Duration
	}{
		{"morning", at(8, 0, 0), false, time.Hour},
		{"shortly before window", at(12, 50, 0), false, 10 * time.Minute},
		{"window start", at(13, 0, 0), false, 15 * time.Minute},
		{"in window", at(13, 7, 0), false, 8 * time.Minute},
		{"in window, aligned", at(14, 15, 0), false, 15 * time.Minute},
		{"window end", at(14, 50, 0), false, 10 * time.Minute},
		{"after window", at(15, 0, 0), false, time.Hour},
		{"in window, tomorrow known", at(13, 7, 0), true, time.Hour},
		{"evening", at(20, 0, 0), false, time.Hour},
	}

	for _, tc := range tc {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, tibberInterval(tc.now, tc.hasTomorrow))
		})
	}
}

// TestTibberChargesZones guards that charge zones alone switch to the energy price base (#34558)
func TestTibberChargesZones(t *testing.T) {
	ts := time.Date(2026, 1, 15, 2, 0, 0, 0, time.Local)
	prices := []tibber.Price{{StartsAt: ts, Total: 0.30, Energy: 0.20}}

	tb := &Tibber{embed: &embed{}}
	require.NoError(t, tb.init())
	assert.InDelta(t, 0.30, tb.rates(prices)[0].Value, 1e-9, "total without charges")

	tb = &Tibber{embed: &embed{
		ChargesZones_: []chargesZoneConfig{{Charges: -0.07, Hours: "00:00-03:00"}},
	}}
	require.NoError(t, tb.init())
	assert.InDelta(t, 0.20-0.07, tb.rates(prices)[0].Value, 1e-9, "energy with zone charges")
}
