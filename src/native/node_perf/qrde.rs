//! Harrell-Davis quantiles over occupied HDR buckets.
use rquickjs::{Ctx, Object, Result};
use std::f64::consts::{SQRT_2, TAU};

fn stirling(x: f64) -> f64 {
    let u = x.recip();
    let s = u * u;
    u * (1. / 12.
        + s * (-1. / 360.
            + s * (1. / 1260. + s * (-1. / 1680. + s * (1. / 1188. - s * 691. / 360360.)))))
}

struct Beta {
    a: f64,
    b: f64,
    mean: f64,
    sigma: f64,
    log_scale: f64,
    large: bool,
}
impl Beta {
    fn new(a: f64, b: f64) -> Self {
        let n = a + b;
        let mean = a / n;
        let large = a.min(b) >= 8.;
        let log_scale = if large {
            0.5 * (a * b / n / TAU).ln() + stirling(n) - stirling(a) - stirling(b)
        } else {
            libm::lgamma(n) - libm::lgamma(a) - libm::lgamma(b)
        };
        Self {
            a,
            b,
            mean,
            sigma: (mean * (1. - mean) / (n + 1.)).sqrt(),
            log_scale,
            large,
        }
    }
    // Evaluate the smaller tail and x(1-x) times its density together.
    fn tail(&self, x: f64) -> (f64, f64) {
        if x <= 0. {
            return (0., 0.);
        }
        if x >= 1. {
            return (1., 0.);
        }
        let (a, b) = (self.a, self.b);
        let n = a + b;
        if a * b / n >= 25_000. {
            let z = (x - self.mean) / self.sigma;
            let cdf = 0.5 * libm::erfc(-z / SQRT_2);
            if z.abs() >= 8. {
                return (cdf, 0.);
            }
            let pdf = (-0.5 * z * z).exp() / TAU.sqrt();
            let skew = 2. * (b - a) * (n + 1.).sqrt() / ((n + 2.) * (a * b).sqrt());
            let kurt = 6. * ((a - b).powi(2) * (n + 1.) - a * b * (n + 2.))
                / (a * b * (n + 2.) * (n + 3.));
            let h2 = z * z - 1.;
            let h3 = z * h2 - 2. * z;
            let h4 = z * h3 - 3. * h2;
            let h5 = z * h4 - 4. * h3;
            let h6 = z * h5 - 5. * h4;
            let adjust = |x, y, w| skew * x / 6. + kurt * y / 24. + skew * skew * w / 72.;
            return (
                (cdf - pdf * adjust(h2, h3, h5)).clamp(0., 1.),
                x * (1. - x) * pdf / self.sigma * (1. + adjust(h3, h4, h6)).max(0.),
            );
        }
        let log = if self.large {
            let d = x - self.mean;
            self.log_scale + a * (d / self.mean).ln_1p() + b * (-d / (1. - self.mean)).ln_1p()
        } else {
            self.log_scale + a * x.ln() + b * (-x).ln_1p()
        };
        let front = log.exp();
        if front == 0. {
            return (0., 0.);
        }
        // Modified Lentz evaluation of the incomplete beta continued fraction.
        let nonzero = |v: f64| {
            if v.abs() < 1e-300 {
                1e-300_f64.copysign(v)
            } else {
                v
            }
        };
        let mut c = 1.;
        let mut d = nonzero(1. - n * x / (a + 1.)).recip();
        let mut value = d;
        for i in 1..=1024 {
            let m = i as f64;
            let t = a + 2. * m;
            let mut delta = 1.;
            for term in [
                m * (b - m) * x / ((t - 1.) * t),
                -(a + m) * (n + m) * x / (t * (t + 1.)),
            ] {
                d = nonzero(1. + term * d).recip();
                c = nonzero(1. + term / c);
                delta = d * c;
                value *= delta;
            }
            if (delta - 1.).abs() < 4. * f64::EPSILON {
                break;
            }
        }
        ((front * value / a).clamp(0., 1.), front)
    }
}
struct Bin {
    low: f64,
    high: f64,
    count: u64,
    end: u64,
}
fn estimate(data: Vec<f64>, probabilities: Vec<f64>, mode: String) -> Vec<f64> {
    let mut total = 0;
    let size = data.len() / 3;
    let mut bins = Vec::with_capacity(size);
    for (i, row) in data.chunks_exact(3).enumerate() {
        let (value, width, count) = (row[0], row[1], row[2] as u64);
        total += count;
        let spread = if count > 1 && (mode == "all" || mode == "hdr" && width > 1.) {
            width / 2.
        } else {
            0.
        };
        let low = if i == 0 && size > 1 {
            value
        } else {
            value - spread
        };
        let high = if i + 1 == size && size > 1 {
            value
        } else {
            value + spread
        };
        bins.push(Bin {
            low,
            high,
            count,
            end: total,
        });
    }
    if bins.is_empty() {
        return vec![];
    }
    let min = bins[0].low;
    let max = bins[size - 1].high;
    let n = total as f64;
    probabilities
        .into_iter()
        .map(|p| {
            if p == 0. || min == max {
                return min;
            }
            if p == 1. {
                return max;
            }
            let a = (n + 1.) * p;
            let b = (n + 1.) * (1. - p);
            let left = Beta::new(a, b);
            let right = Beta::new(b, a);
            let mut prev = 0.;
            let mut upper = false;
            let mut prev_front = 0.;
            let mut value = 0.;
            let support = if a * b / (a + b) >= 25_000. {
                12. * left.sigma
            } else {
                1.
            };
            let start = bins.partition_point(|bin| (bin.end as f64) < (p - support) * n);
            for bin in &bins[start..] {
                let u0 = (bin.end - bin.count) as f64 / n;
                let u1 = bin.end as f64 / n;
                let (mass, front) = if u1 <= (a + 1.) / (a + b + 2.) {
                    let (cdf, f) = left.tail(u1);
                    let m = (cdf - prev).max(0.);
                    prev += m;
                    (m, f)
                } else {
                    if !upper {
                        upper = true;
                        prev = 1. - prev;
                    }
                    let (sf, f) = right.tail((total - bin.end) as f64 / n);
                    let m = (prev - sf).max(0.);
                    prev -= m;
                    (m, f)
                };
                value += bin.low * mass;
                if bin.high != bin.low {
                    let width = bin.count as f64 / n;
                    let moment = (left.mean - u0) * mass - (front - prev_front) / (a + b);
                    value += (bin.high - bin.low) * (moment / width).clamp(0., mass);
                }
                prev_front = front;
                if upper && (prev == 0. || u1 > p + support) {
                    value += prev * max;
                    break;
                }
            }
            value.clamp(min, max)
        })
        .collect()
}
#[rquickjs::function]
fn qrde<'js>(
    ctx: Ctx<'js>,
    data: Vec<f64>,
    probabilities: Vec<f64>,
    mode: String,
) -> Result<rquickjs::Value<'js>> {
    #[cfg(feature = "async-io")]
    {
        use crate::engine::event_loop::TaskDelivery;
        use rquickjs::IntoJs;
        Ok(
            super::super::promise::spawn_promise(&ctx, true, async move {
                let result = blocking::unblock(move || estimate(data, probabilities, mode)).await;
                TaskDelivery::resolve(move |ctx| result.into_js(ctx))
            })?
            .into_value(),
        )
    }
    #[cfg(not(feature = "async-io"))]
    {
        use rquickjs::IntoJs;
        estimate(data, probabilities, mode).into_js(&ctx)
    }
}
pub(super) fn install(object: &Object) -> Result<()> {
    object.set("qrde", js_qrde)
}
