use nanojs_format::{
    app, archive,
    index::{Index, Package},
    njc, signatures, Format,
};
use std::collections::BTreeMap;

const ENGINE: &[u8; 8] = b"engine01";

#[test]
fn entry_rejects_corrupt_payload_and_signatures() {
    let mut bytes = njc::encode(ENGINE, Format::Cjs, b"bytecode");
    let mut block = vec![0; 40];
    block[4] = 3;
    block.extend(b"sig");
    signatures::append(&mut bytes, block).unwrap();
    let record = njc::parse(ENGINE, &bytes).unwrap();
    assert_eq!(record.format, Format::Cjs);
    assert_eq!(record.payload, b"bytecode");
    assert_eq!(record.signatures[0].bytes, b"sig");
    assert!(njc::parse(b"engine02", &bytes).is_err());
    for i in [0, 8, 12, 16, 24, 32, 64, 76, 115] {
        bytes[i] ^= 1;
        assert!(njc::parse(ENGINE, &bytes).is_err(), "{i}");
        bytes[i] ^= 1;
    }
}

fn archive() -> Vec<u8> {
    let input = archive::Input {
        id: "pkg",
        digest: [1; 32],
        deps: &BTreeMap::from([("dep".into(), "dep.njc".into())]),
        exports: [BTreeMap::new(), BTreeMap::from([(".".into(), 0)])],
        payload: BTreeMap::from([("main.cjs".into(), (1, b"bytecode".to_vec()))]),
        names: BTreeMap::from([("main.cjs".into(), "x,y".into())]),
    };
    archive::encode(ENGINE, input).unwrap()
}
#[test]
fn archive_validates_offsets_tables_and_hashes() {
    let mut bytes = archive();
    let hash = "01".repeat(32);
    let pkg = archive::parse(ENGINE, &bytes, &hash).unwrap();
    assert_eq!(pkg.exports[1]["."], "main.cjs");
    assert_eq!(pkg.deps["dep"], "dep.njc");
    let file = &pkg.files["main.cjs"];
    assert_eq!(file.names, "x,y");
    assert_eq!(&bytes[file.range.clone()], b"bytecode");
    for i in 0..bytes.len() {
        assert!(archive::parse(ENGINE, &bytes[..i], &hash).is_err())
    }
    for i in [12, 16, 24, 32, 68, 100, 112, 116, 120, 144, bytes.len() - 1] {
        bytes[i] ^= 1;
        assert!(archive::parse(ENGINE, &bytes, &hash).is_err(), "{i}");
        bytes[i] ^= 1;
    }
}
fn index() -> Index {
    let mut index = Index::new(ENGINE);
    index.root_deps.insert("pkg".into(), "a.njc".into());
    index.packages.insert(
        "a.njc".into(),
        Package {
            src_hash: "01".repeat(32),
            instance_hash: None,
            sha256: None,
        },
    );
    index
}
#[test]
fn index_checks_engine_paths_and_instance_collisions() {
    let mut j = index();
    let bytes = j.encode().unwrap();
    assert_eq!(
        Index::parse(&bytes, ENGINE).unwrap().root_deps["pkg"],
        "a.njc"
    );
    assert!(Index::parse(&bytes, b"engine02").is_err());
    j.packages
        .insert("b.njc".into(), j.packages["a.njc"].clone());
    assert!(j.encode().is_err());
    let mut pkg = j.packages.remove("b.njc").unwrap();
    pkg.instance_hash = Some("02".repeat(32));
    j.packages.insert("../b.njc".into(), pkg);
    assert!(j.encode().is_err());
}
#[test]
fn app_views_and_assets_have_checked_boundaries() {
    let mut assets = vec![];
    app::append_asset(&mut assets, "info/data", b"data").unwrap();
    assert!(app::append_asset(&mut assets, "../bad", &[]).is_err());
    let mut b = app::encode(index(), 0, vec![("a.njc".into(), archive())], &assets).unwrap();
    let n = b.len() - app::TRAILER;
    assert_eq!(
        app::payload_len(b[n..].try_into().unwrap()).unwrap(),
        Some(n)
    );
    let record = app::parse(ENGINE, &b[..n]).unwrap();
    let range = record.blobs["a.njc"].clone();
    assert_eq!(range.start % 8, 0);
    assert_eq!(b[range.clone()], archive());
    let mut s = record.assets;
    assert_eq!(
        app::next_asset(&mut s).unwrap(),
        Some(("info/data", &b"data"[..]))
    );
    assert!(app::next_asset(&mut s).unwrap().is_none());
    b[range.start] ^= 1;
    assert!(app::parse(ENGINE, &b[..n]).is_err());
    assert!(app::payload_len(&[0; 24]).unwrap().is_none());
}
