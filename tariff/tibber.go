package tariff

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/cenkalti/backoff/v4"
	"github.com/evcc-io/evcc/api"
	"github.com/evcc-io/evcc/meter/tibber"
	"github.com/evcc-io/evcc/util"
	"github.com/evcc-io/evcc/util/request"
	"github.com/hasura/go-graphql-client"
)

type Tibber struct {
	*embed
	log    *util.Logger
	homeID string
	client *tibber.Client
	data   *util.Monitor[api.Rates]
}

var _ api.Tariff = (*Tibber)(nil)

func init() {
	registry.Add("tibber", NewTibberFromConfig)
}

func NewTibberFromConfig(other map[string]any) (api.Tariff, error) {
	var cc struct {
		embed  `mapstructure:",squash"`
		Token  string
		HomeID string
	}

	if err := util.DecodeOther(other, &cc); err != nil {
		return nil, err
	}

	if cc.Token == "" {
		return nil, api.ErrMissingToken
	}

	if err := cc.init(); err != nil {
		return nil, err
	}

	log := util.NewLogger("tibber").Redact(cc.Token, cc.HomeID)

	t := &Tibber{
		embed:  &cc.embed,
		log:    log,
		homeID: cc.HomeID,
		client: tibber.NewClient(log, cc.Token),
		data:   util.NewMonitor[api.Rates](2 * time.Hour),
	}

	if t.homeID == "" {
		home, err := t.client.DefaultHome(t.homeID)
		if err != nil {
			return nil, err
		}

		t.homeID = home.ID
	}

	return runOrError(t)
}

func (t *Tibber) run(done chan error) {
	var once sync.Once

	v := map[string]any{
		"id": graphql.ID(t.homeID),
	}

	var (
		wait        time.Duration
		hasTomorrow bool
	)

	for {
		<-time.After(wait)
		wait = tibberInterval(time.Now(), hasTomorrow)

		var res struct {
			Viewer struct {
				Home struct {
					ID                  string
					TimeZone            string
					CurrentSubscription tibber.Subscription
				} `graphql:"home(id: $id)"`
			}
		}

		if err := backoff.Retry(func() error {
			ctx, cancel := context.WithTimeout(context.Background(), request.Timeout)
			defer cancel()
			return t.client.Query(ctx, &res, v)
		}, bo()); err != nil {
			if reportError(&once, done, err) {
				return
			}

			t.log.ERROR.Println(err)
			continue
		}

		pi := res.Viewer.Home.CurrentSubscription.PriceInfo
		data := append(t.rates(pi.Today), t.rates(pi.Tomorrow)...)

		hasTomorrow = len(pi.Tomorrow) > 0
		wait = tibberInterval(time.Now(), hasTomorrow)

		mergeRates(t.data, data)
		once.Do(func() { close(done) })
	}
}

// tibberInterval returns the wait until the next poll. Tibber publishes next day prices
// in the early afternoon, so poll every 15 minutes between 13:00 and 15:00 until they are available.
func tibberInterval(now time.Time, hasTomorrow bool) time.Duration {
	const (
		interval    = time.Hour
		windowStart = 13
		windowEnd   = 15
		step        = 15
	)

	if hasTomorrow {
		return interval
	}

	y, m, d := now.Date()
	start := time.Date(y, m, d, windowStart, 0, 0, 0, now.Location())
	end := time.Date(y, m, d, windowEnd, 0, 0, 0, now.Location())

	switch {
	case now.Before(start):
		return min(interval, start.Sub(now))
	case now.Before(end):
		next := time.Date(y, m, d, now.Hour(), (now.Minute()/step+1)*step, 0, 0, now.Location())
		return min(interval, next.Sub(now))
	default:
		return interval
	}
}

func (t *Tibber) rates(pi []tibber.Price) api.Rates {
	data := make(api.Rates, 0, len(pi))
	for _, r := range pi {
		price := r.Total
		if t.Charges != 0 || len(t.chargesZones) > 0 || t.Tax != 0 || t.Formula != "" {
			price = t.totalPrice(r.Energy, r.StartsAt)
		}
		ar := api.Rate{
			Start: r.StartsAt.Local(),
			End:   r.StartsAt.Add(SlotDuration).Local(),
			Value: price,
		}
		data = append(data, ar)
	}
	return data
}

// Rates implements the api.Tariff interface
func (t *Tibber) Rates() (api.Rates, error) {
	var res api.Rates
	err := t.data.GetFunc(func(val api.Rates) {
		res = slices.Clone(val)
	})
	return res, err
}

// Type implements the api.Tariff interface
func (t *Tibber) Type() api.TariffType {
	return api.TariffTypePriceForecast
}
