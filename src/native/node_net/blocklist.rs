use rquickjs::{
    class::{Trace, Tracer},
    Class, Ctx, Exception, JsLifetime, Result,
};
use std::net::IpAddr;
use std::sync::{Arc, RwLock};

#[derive(PartialEq)]
struct Rule {
    start: u128,
    end: u128,
    label: String,
}

// Represent IPv4 in its IPv6-mapped range so either notation matches.
fn numeric(ip: IpAddr) -> u128 {
    match ip {
        IpAddr::V4(v) => v.to_ipv6_mapped().to_bits(),
        IpAddr::V6(v) => v.to_bits(),
    }
}

#[derive(Clone, Default)]
#[rquickjs::class]
pub(crate) struct Rules {
    entries: Arc<RwLock<Vec<Rule>>>,
}
impl<'js> Trace<'js> for Rules {
    fn trace<'a>(&self, _: Tracer<'a, 'js>) {}
}
// Rules contain only owned Rust data and can outlive any one realm.
unsafe impl<'js> JsLifetime<'js> for Rules {
    type Changed<'to> = Self;
}

#[rquickjs::methods]
impl Rules {
    fn change(
        &self,
        ctx: Ctx<'_>,
        address: String,
        last: Option<String>,
        prefix: Option<u32>,
        remove: bool,
    ) -> Result<bool> {
        let parse = |s: &str| {
            s.parse::<IpAddr>()
                .map_err(|_| Exception::throw_type(&ctx, "Invalid socket address"))
        };
        let ip = parse(&address)?;
        let family = if ip.is_ipv4() { 4 } else { 6 };
        let value = numeric(ip);
        let rule = if let Some(last) = last {
            let other = parse(&last)?;
            let end = numeric(other);
            if other.is_ipv4() != ip.is_ipv4() || value > end {
                return Ok(false);
            }
            Rule {
                start: value,
                end,
                label: format!("Range: IPv{family} {ip}-{other}"),
            }
        } else if let Some(prefix) = prefix {
            let bits: u32 = if ip.is_ipv4() { 32 } else { 128 };
            let host = bits
                .checked_sub(prefix)
                .ok_or_else(|| Exception::throw_range(&ctx, "Invalid prefix length"))?;
            let mask = u128::MAX.checked_shl(host).unwrap_or(0);
            Rule {
                start: value & mask,
                end: value | !mask,
                label: format!("Subnet: IPv{family} {ip}/{prefix}"),
            }
        } else {
            Rule {
                start: value,
                end: value,
                label: format!("Address: IPv{family} {ip}"),
            }
        };
        let mut rules = self.entries.write().unwrap();
        if remove {
            rules.retain(|existing| existing != &rule);
        } else if !rules.contains(&rule) {
            rules.push(rule);
        }
        Ok(true)
    }
    fn check(&self, address: String) -> bool {
        let Ok(ip) = address.parse() else {
            return false;
        };
        let target = numeric(ip);
        self.entries
            .read()
            .unwrap()
            .iter()
            .any(|rule| (rule.start..=rule.end).contains(&target))
    }
    fn clear(&self) {
        self.entries.write().unwrap().clear();
    }
    fn size(&self) -> usize {
        self.entries.read().unwrap().len()
    }
    fn labels(&self) -> Vec<String> {
        self.entries
            .read()
            .unwrap()
            .iter()
            .rev()
            .map(|rule| rule.label.clone())
            .collect()
    }
}
#[rquickjs::function]
pub(super) fn block_list<'js>(ctx: Ctx<'js>) -> Result<Class<'js, Rules>> {
    Class::instance(ctx, Rules::default())
}
