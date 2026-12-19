//! Select sibling packages before wiring peer edges. An edge points to the
//! provider's node, so its own dependencies resolve in its original scope.
use crate::source::{Package, Sources};
use crate::spec;
use crate::util::hash;
use crate::version;
use crate::Map;
use crate::{
    lockfile::LockedPackage,
    model::{Dependency, Manifest, Overrides},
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
    active: BTreeMap<String, Vec<(Overrides, usize)>>,
    // Reuse subtrees when all inherited names they consulted still resolve
    // identically, including optional peers that were absent.
    memo: BTreeMap<PathBuf, Vec<(Overrides, ScopeInputs, Edges)>>,
}

struct Peer {
    owner: String,
    range: String,
    optional: bool,
    workspace: Option<String>,
    overridden: bool,
}

fn peers(
    m: &Manifest,
    overrides: &Overrides,
    owner: &str,
    groups: &mut BTreeMap<String, Vec<Peer>>,
) -> Result<()> {
    if m.nano {
        return Ok(());
    }
    for (name, spec) in &m.peers {
        if m.optional.contains_key(name) || (!owner.is_empty() && m.dependencies.contains_key(name))
        {
            continue;
        }
        let replacement = overrides.range(name);
        let spec = replacement.unwrap_or(spec);
        let (workspace, range) = if let Some(target) = spec.strip_prefix("workspace:") {
            spec::valid_npm(name)?;
            let (member, range) = spec::workspace_range(name, target)?;
            (Some(member.to_owned()), range.to_owned())
        } else {
            (None, spec::parse(name, &Dependency::Range(spec.into()))?.1)
        };
        ensure!(!name.contains(':'), "invalid peer dependency {name}");
        groups.entry(name.clone()).or_default().push(Peer {
            owner: owner.to_owned(),
            overridden: replacement.is_some(),
            workspace,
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
        overrides: &Overrides,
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
                // Root peers, like root dependencies, are direct requirements.
                let empty = Overrides::default();
                let own = if dir == sources.workspace.root {
                    &empty
                } else {
                    overrides
                };
                peers(m, own, "", &mut groups)?;
            }
            for (name, p) in local.iter() {
                peers(
                    &p.manifest,
                    &overrides.under(&p.manifest)?,
                    name,
                    &mut groups,
                )?;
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
                let member = requests.iter().find_map(|r| r.workspace.as_ref());
                let spec = if let Some(p) = current {
                    if member.is_some()
                        || !p.meta.source.starts_with("npm:")
                        || p.meta.version.is_none()
                    {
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
                } else if let Some(member) = member {
                    Dependency::Workspace {
                        workspace: crate::model::Member::Named(member.clone()),
                        version: None,
                    }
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
                // An explicit workspace override comes from the project even if
                // the package requesting the peer was loaded from the registry.
                let origin = if requests
                    .iter()
                    .any(|r| r.overridden && r.workspace.is_some())
                {
                    sources.workspace.root.as_path()
                } else {
                    dir
                };
                let pkg = sources
                    .select(origin, &key, &spec, false, &constraints)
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
        overrides: &Overrides,
        inherited: &Edges,
    ) -> Result<(Edges, BTreeSet<String>)> {
        let mut local = BTreeMap::new();
        let mut result = Edges::new();
        let mut used = BTreeSet::new();
        for (key, spec, optional) in m.effective_dependencies(root) {
            let replacement = if !root || dir != sources.workspace.root {
                overrides.range(key).map(|s| Dependency::Range(s.into()))
            } else {
                None
            };
            let origin = if matches!(&replacement,Some(Dependency::Range(s)) if s.starts_with("workspace:"))
            {
                sources.workspace.root.as_path()
            } else {
                dir
            };
            let spec = replacement.as_ref().unwrap_or(spec);
            if let Some(pkg) = sources
                .select(origin, key, spec, optional, &[])
                .with_context(|| format!("{}: dependency {key}", dir.display()))?
            {
                ensure!(
                    local.insert(key.clone(), pkg).is_none(),
                    "duplicate dependency {key}"
                );
            }
        }
        let declared: BTreeSet<_> = local.keys().cloned().collect();
        let groups = self.resolve_peers(
            sources,
            dir,
            root.then_some(m),
            overrides,
            &mut local,
            inherited,
            &mut used,
        )?;
        let mut visible = inherited.clone();
        let mut siblings = Edges::new();
        let mut pending = Vec::new();
        for (key, pkg) in &local {
            let child_rules = overrides.under(&pkg.manifest)?;
            let ancestor = self
                .active
                .get(&pkg.id)
                .and_then(|stack| stack.iter().rev().find(|(rules, _)| rules == &child_rules));
            let id = if let Some((_, ancestor)) = ancestor {
                ensure!(
                    pkg.id.starts_with("npm:") || !pkg.manifest.nano,
                    "cyclic package graph at {}",
                    pkg.id
                );
                *ancestor
            } else {
                pending.push((key, pkg, child_rules));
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
                if let Some(member) = &r.workspace {
                    let path = sources.workspace.member_path(member, Some(&r.range))?;
                    ensure!(
                        dunce::simplified(&p.dir) == path,
                        "peer dependency {name} must resolve to workspace member {member}"
                    );
                } else {
                    ensure!(
                        p.satisfies(&r.range)?,
                        "peer dependency {name}@{} required by {} conflicts with {}",
                        r.range,
                        if r.owner.is_empty() { "root" } else { &r.owner },
                        p.version().unwrap_or("unversioned")
                    );
                }
                self.nodes[provider].peers.insert(r.range);
                if r.owner.is_empty() {
                    result.insert(name.clone(), provider);
                } else {
                    let owner = siblings[&r.owner];
                    self.nodes[owner].deps.insert(name.clone(), provider);
                }
            }
        }

        for (key, p, child_rules) in pending {
            let id = siblings[key];
            let cached = self.memo.get(&p.dir).and_then(|entries| {
                entries.iter().find(|(rules, inputs, _)| {
                    *rules == child_rules
                        && inputs
                            .iter()
                            .all(|(key, target)| visible.get(key) == target.as_ref())
                })
            });
            let (_, inputs, deps) = if let Some(entry) = cached {
                entry.clone()
            } else {
                self.active
                    .entry(p.id.clone())
                    .or_default()
                    .push((child_rules.clone(), id));
                let (deps, read) =
                    self.scope(sources, &p.manifest, &p.dir, false, &child_rules, &visible)?;
                self.active.get_mut(&p.id).unwrap().pop();
                let inputs = read
                    .into_iter()
                    .map(|k| {
                        let value = visible.get(&k).copied();
                        (k, value)
                    })
                    .collect();
                let entry = (child_rules, inputs, deps);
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
    let mut resolver = Resolver::default();
    let overrides = Overrides::new(root)?;
    let mut projects = BTreeMap::new();
    let workspace = sources.workspace;
    for (path, m) in std::iter::once((&workspace.root, root))
        .chain(workspace.members.values().map(|(p, m)| (p, m)))
    {
        sources
            .compatible(m)
            .with_context(|| format!("{}: runtime", path.display()))?;
        let rules = if path == &workspace.root {
            overrides.clone()
        } else {
            overrides.under(m)?
        };
        let (edges, _) = resolver.scope(sources, m, path, true, &rules, &Edges::new())?;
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
