//! Select sibling packages before wiring peer edges. An edge points to the
//! provider's node, so its own dependencies resolve in its original scope.
use crate::source::{Package, Sources};
use crate::spec;
use crate::util::hash;
use crate::version;
use crate::Map;
use crate::{
    lockfile::LockedPackage,
    model::{Dependency, Manifest},
};
use anyhow::{ensure, Context, Result};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;

type Edges = BTreeMap<String, usize>;
type ScopeInputs = BTreeMap<String, Option<usize>>;
type Packages = BTreeMap<String, Rc<Package>>;

struct Node {
    package: Rc<Package>,
    deps: Edges,
    peers: BTreeSet<String>,
    ranges: Vec<String>,
}

#[derive(Default)]
struct Resolver {
    nodes: Vec<Node>,
    overrides: serde_json::Value,
    active: Edges,
    // Reuse subtrees when all inherited names they consulted still resolve
    // identically, including optional peers that were absent.
    memo: BTreeMap<PathBuf, Vec<(ScopeInputs, Edges)>>,
}

struct Peer {
    owner: String,
    range: String,
    optional: bool,
}

fn peers(m: &Manifest, owner: &str, groups: &mut BTreeMap<String, Vec<Peer>>) -> Result<()> {
    if m.nano {
        return Ok(());
    }
    for (name, spec) in &m.peers {
        if m.optional.contains_key(name) || (!owner.is_empty() && m.dependencies.contains_key(name))
        {
            continue;
        }
        let (_, range) = spec::parse(name, &Dependency::Range(spec.clone()))?;
        ensure!(!name.contains(':'), "invalid peer dependency {name}");
        groups.entry(name.clone()).or_default().push(Peer {
            owner: owner.to_owned(),
            range,
            optional: m.peer_meta.get(name).is_some_and(|v| v.optional),
        });
    }
    Ok(())
}

impl Package {
    fn version(&self) -> Option<&str> {
        self.meta
            .version
            .as_deref()
            .or(self.manifest.version.as_deref())
            .or(self.manifest.package.version.as_deref())
    }
    fn satisfies(&self, range: &str) -> Result<bool> {
        // Local paths and replacements can be unversioned.
        let Some(version) = self.version() else {
            return Ok(true);
        };
        version::matches(
            range,
            &semver::Version::parse(version.trim_start_matches('v'))?,
        )
    }
}

impl Resolver {
    fn resolve_peers(
        &mut self,
        sources: &mut Sources,
        dir: &Path,
        root: Option<&Manifest>,
        local: &mut Packages,
        inherited: &Edges,
        used: &mut BTreeSet<String>,
    ) -> Result<BTreeMap<String, Vec<Peer>>> {
        // Required peers missing from the environment belong to this sibling
        // set. Their own peers may in turn add providers or narrow a range.
        let mut seen = BTreeSet::new();
        loop {
            let state: Map = local
                .iter()
                .map(|(k, p)| (k.clone(), p.id.clone()))
                .collect();
            ensure!(
                seen.insert(state),
                "inconsistent peer dependency constraints"
            );
            let mut groups = BTreeMap::new();
            if let Some(m) = root {
                peers(m, "", &mut groups)?;
            }
            for (name, p) in local.iter() {
                peers(&p.manifest, name, &mut groups)?;
            }
            let mut changed = false;
            for (name, requests) in &groups {
                let key = provider_key(local, name);
                let current = local.get(&key);
                if current.is_none() {
                    used.insert(name.clone());
                    if inherited.contains_key(name) || requests.iter().all(|r| r.optional) {
                        continue;
                    }
                }
                let constraints: Vec<_> = requests.iter().map(|r| r.range.clone()).collect();
                let spec = if let Some(p) = current {
                    if !p.meta.source.starts_with("npm:") || p.meta.version.is_none() {
                        continue;
                    }
                    let range = p.meta.range.as_deref().context("missing npm range")?;
                    let mut matches = true;
                    for range in &constraints {
                        matches &= p.satisfies(range)?;
                    }
                    if matches
                        || matches!(
                            version::Requirement::parse(range)?,
                            version::Requirement::Exact(_)
                        )
                    {
                        continue;
                    }
                    Dependency::Range(format!("{}@{range}", p.meta.source))
                } else {
                    Dependency::Range(
                        requests
                            .iter()
                            .find(|r| !r.optional)
                            .context("missing required peer range")?
                            .range
                            .clone(),
                    )
                };
                let pkg = sources
                    .select(dir, &key, &spec, false, &constraints)
                    .with_context(|| {
                        format!(
                            "cannot resolve peer {name} matching {}",
                            constraints.join(", ")
                        )
                    })?
                    .context("missing required peer")?;
                local.insert(key, pkg);
                changed = true;
            }
            if !changed {
                return Ok(groups);
            }
        }
    }

    fn scope(
        &mut self,
        sources: &mut Sources,
        m: &Manifest,
        dir: &Path,
        root: bool,
        inherited: &Edges,
    ) -> Result<(Edges, BTreeSet<String>)> {
        let mut local = BTreeMap::new();
        let mut result = Edges::new();
        let mut used = BTreeSet::new();
        for (deps, enabled, npm_dev, optional) in [
            (&m.dependencies, true, false, false),
            (&m.dev, root, false, false),
            (&m.npm_dev, root && !m.nano, true, false),
            (&m.optional, !m.nano, false, true),
        ] {
            if !enabled {
                continue;
            }
            for (key, spec) in deps {
                if npm_dev && local.contains_key(key)
                    || !m.nano && !optional && m.optional.contains_key(key)
                {
                    continue;
                }
                let replacement;
                let spec = if !root || dir != sources.workspace.root {
                    let rule = &self.overrides[key];
                    if let Some(range) = rule.as_str().or_else(|| rule.get(".")?.as_str()) {
                        replacement = Dependency::Range(range.into());
                        &replacement
                    } else {
                        spec
                    }
                } else {
                    spec
                };
                if let Some(pkg) = sources
                    .select(dir, key, spec, optional, &[])
                    .with_context(|| format!("{}: dependency {key}", dir.display()))?
                {
                    ensure!(
                        local.insert(key.clone(), pkg).is_none(),
                        "duplicate dependency {key}"
                    );
                }
            }
        }
        let declared: BTreeSet<_> = local.keys().cloned().collect();
        let groups = self.resolve_peers(
            sources,
            dir,
            root.then_some(m),
            &mut local,
            inherited,
            &mut used,
        )?;
        let mut visible = inherited.clone();
        let mut siblings = Edges::new();
        for (key, pkg) in &local {
            let id = if let Some(&ancestor) = self.active.get(&pkg.id) {
                ensure!(
                    pkg.id.starts_with("npm:") || !pkg.manifest.nano,
                    "cyclic package graph at {}",
                    pkg.id
                );
                ancestor
            } else {
                let id = self.nodes.len();
                self.nodes.push(Node {
                    package: pkg.clone(),
                    deps: Edges::new(),
                    peers: Default::default(),
                    ranges: Vec::new(),
                });
                id
            };
            if let Some(range) = pkg.meta.range.as_deref() {
                self.nodes[id].ranges.push(range.to_owned());
            }
            siblings.insert(key.clone(), id);
            if declared.contains(key) {
                result.insert(key.clone(), id);
            }
            let bare = key.strip_prefix("npm:").unwrap_or(key);
            if key == bare || !local.contains_key(bare) {
                visible.insert(bare.to_owned(), id);
            }
        }
        for (name, requests) in groups {
            let Some(&provider) = visible.get(&name) else {
                continue;
            };
            for r in requests {
                let p = &self.nodes[provider].package;
                ensure!(
                    p.satisfies(&r.range)?,
                    "peer dependency {name}@{} required by {} conflicts with {}",
                    r.range,
                    if r.owner.is_empty() { "root" } else { &r.owner },
                    p.version().unwrap_or("unversioned")
                );
                self.nodes[provider].peers.insert(r.range);
                if r.owner.is_empty() {
                    result.insert(name.clone(), provider);
                } else {
                    let owner = siblings[&r.owner];
                    self.nodes[owner].deps.insert(name.clone(), provider);
                }
            }
        }

        for (key, p) in &local {
            if self.active.contains_key(&p.id) {
                continue;
            }
            let id = siblings[key];
            let cached = self.memo.get(&p.dir).and_then(|entries| {
                entries.iter().find(|(inputs, _)| {
                    inputs
                        .iter()
                        .all(|(key, target)| visible.get(key) == target.as_ref())
                })
            });
            let (inputs, deps) = if let Some(entry) = cached {
                entry.clone()
            } else {
                self.active.insert(p.id.clone(), id);
                let (deps, read) = self.scope(sources, &p.manifest, &p.dir, false, &visible)?;
                self.active.remove(&p.id);
                let inputs = read
                    .into_iter()
                    .map(|k| {
                        let value = visible.get(&k).copied();
                        (k, value)
                    })
                    .collect();
                let entry = (inputs, deps);
                self.memo
                    .entry(p.dir.clone())
                    .or_default()
                    .push(entry.clone());
                entry
            };
            used.extend(
                inputs
                    .into_keys()
                    .filter(|k| !local.contains_key(&provider_key(&local, k))),
            );
            self.nodes[id].deps.extend(deps);
        }
        Ok((result, used))
    }
}

fn provider_key(local: &Packages, name: &str) -> String {
    let npm = format!("npm:{name}");
    if !local.contains_key(name) && local.contains_key(&npm) {
        npm
    } else {
        name.to_owned()
    }
}

// Two occurrences can share an archive iff their sources and all their
// dependency targets agree. Refine classes until stable, including cycles.
fn classes(nodes: &[Node]) -> Vec<usize> {
    let mut ids = vec![0; nodes.len()];
    loop {
        let mut groups = BTreeMap::new();
        let next: Vec<_> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| {
                let edges: Vec<_> = n.deps.iter().map(|(name, &i)| (name, ids[i])).collect();
                *groups.entry((&n.package.id, edges)).or_insert(i)
            })
            .collect();
        if ids == next {
            return ids;
        }
        ids = next;
    }
}

struct Instance {
    id: String,
    hash: String,
    node: Node,
}

type Instances = BTreeMap<usize, Instance>;

fn instances(nodes: Vec<Node>, projects: &mut BTreeMap<PathBuf, Edges>) -> Instances {
    let classes = classes(&nodes);
    let mut counts = BTreeMap::new();
    let mut instances = Instances::new();
    for edges in projects.values_mut() {
        for target in edges.values_mut() {
            *target = classes[*target];
        }
    }
    for (i, mut node) in nodes.into_iter().enumerate() {
        if let Some(existing) = instances.get_mut(&classes[i]) {
            existing.node.ranges.extend(node.ranges);
            existing.node.peers.extend(node.peers);
            continue;
        }
        for target in node.deps.values_mut() {
            *target = classes[*target];
        }
        let p = &node.package;
        let count = counts.entry(p.src.clone()).or_insert(0);
        let (id, hash) = if *count == 0 {
            (p.id.clone(), p.src.clone())
        } else {
            let id = format!("{}#{}", p.id, *count);
            let directory = hash(format!("{}:{id}", p.src));
            (id, directory)
        };
        *count += 1;
        instances.insert(i, Instance { id, hash, node });
    }
    instances
}

fn locked(edges: &Edges, packages: &Instances) -> Map {
    edges
        .iter()
        .map(|(key, &i)| (key.clone(), packages[&i].id.clone()))
        .collect()
}

/// Logical IDs and edges only. File names are assigned after version selection.
pub struct Resolution {
    pub projects: BTreeMap<PathBuf, Map>,
    pub packages: Vec<ResolvedPackage>,
}

pub struct ResolvedPackage {
    pub id: String,
    pub hash: String,
    pub source: Rc<Package>,
    pub deps: Map,
    pub meta: LockedPackage,
}

pub fn solve(sources: &mut Sources, root: &Manifest) -> Result<Resolution> {
    let mut resolver = Resolver {
        overrides: root.overrides.clone(),
        ..Default::default()
    };
    let mut projects = BTreeMap::new();
    let workspace = sources.workspace;
    for (path, m) in std::iter::once((&workspace.root, root))
        .chain(workspace.members.values().map(|(p, m)| (p, m)))
    {
        sources
            .compatible(m)
            .with_context(|| format!("{}: runtime", path.display()))?;
        let (edges, _) = resolver.scope(sources, m, path, true, &Edges::new())?;
        projects.insert(path.clone(), edges);
    }
    let instances = instances(resolver.nodes, &mut projects);
    let mut packages = Vec::new();
    let mut seen = BTreeSet::new();
    for edges in projects.values() {
        for &target in edges.values() {
            visit(target, &instances, &mut seen, &mut packages);
        }
    }
    let projects = projects
        .into_iter()
        .map(|(path, edges)| (path, locked(&edges, &instances)))
        .collect();
    Ok(Resolution { projects, packages })
}

// A dependency precedes its importer except for back edges.
fn visit(
    i: usize,
    packages: &Instances,
    seen: &mut BTreeSet<usize>,
    out: &mut Vec<ResolvedPackage>,
) {
    if !seen.insert(i) {
        return;
    }
    let pkg = &packages[&i];
    for &target in pkg.node.deps.values() {
        visit(target, packages, seen, out);
    }
    let source = &pkg.node.package;
    let mut meta = source.meta.clone();
    meta.id = pkg.id.clone();
    let deps = locked(&pkg.node.deps, packages);
    meta.deps = deps.clone();
    if meta.version.is_some() {
        let mut ranges = Vec::new();
        for range in &pkg.node.ranges {
            if !ranges.contains(&range) {
                ranges.push(range);
            }
        }
        meta.ranges = ranges.into_iter().cloned().collect();
        meta.peer_ranges = pkg.node.peers.iter().cloned().collect();
    }

    out.push(ResolvedPackage {
        id: pkg.id.clone(),
        hash: pkg.hash.clone(),
        source: source.clone(),
        deps,
        meta,
    });
}
