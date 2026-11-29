use std::path::Path;

use super::{GIB, Resources, capacity, free_space};
use crate::settings::Settings;

fn resources(cores: u32, memory_gib: u64, free_disk_gib: u64) -> Resources {
    Resources {
        cores,
        memory_bytes: memory_gib * GIB,
        free_disk_bytes: free_disk_gib * GIB,
    }
}

#[test]
fn sixteen_cores_thirty_two_gib_is_eight() {
    assert_eq!(capacity(&Settings::default(), &resources(16, 32, 500)), 8);
}

#[test]
fn memory_bounds_capacity() {
    assert_eq!(capacity(&Settings::default(), &resources(32, 16, 500)), 4);
}

#[test]
fn disk_bounds_capacity() {
    assert_eq!(capacity(&Settings::default(), &resources(16, 64, 35)), 3);
}

#[test]
fn never_below_one() {
    assert_eq!(capacity(&Settings::default(), &resources(2, 3, 5)), 1);
}

#[test]
fn settings_change_the_formula() {
    let settings = Settings {
        cpus_per_session: Some(4.0),
        memory_gib_per_session: Some(6),
        ..Settings::default()
    };
    assert_eq!(capacity(&settings, &resources(16, 64, 500)), 4);
    assert_eq!(capacity(&settings, &resources(64, 64, 500)), 10);
}

#[test]
fn explicit_capacity_wins() {
    let settings = Settings {
        capacity: Some(10),
        ..Settings::default()
    };
    assert_eq!(capacity(&settings, &resources(2, 3, 5)), 10);
}

#[test]
fn free_disk_comes_from_the_longest_mount_point() {
    let disks = [
        (Path::new("/"), 100),
        (Path::new("/home"), 200),
        (Path::new("/home/a/big"), 300),
    ];
    assert_eq!(free_space(Path::new("/home/a/data"), disks), 200);
    assert_eq!(free_space(Path::new("/home/a/big/data"), disks), 300);
    assert_eq!(free_space(Path::new("/homework/data"), disks), 100);
    assert_eq!(
        free_space(Path::new("/srv"), [(Path::new("/home"), 200)]),
        0
    );
}
