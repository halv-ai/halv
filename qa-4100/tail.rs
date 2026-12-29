
impl Root {
    /// Like `terminate`, with the time of the stop and a gap before the kill.
    pub(super) fn measure(self, gap: Duration) -> (Duration, usize) {
        let identity = self.identity.unwrap();
        let start = std::time::Instant::now();
        let mut scans = 0;
        let found = stop(identity, || {
            scans += 1;
            process_table()
        });
        let time = start.elapsed();
        thread::sleep(gap);
        kill(identity, &found);
        (time, scans)
    }
}
