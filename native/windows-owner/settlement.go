package main

import "time"

// The OS owner supplies observations, never a PID list. No error path releases
// custody: unknown Query/Terminate/leader-wait results retain the job and retry.
// A leader that exits is itself a cleanup trigger, even without pipe EOF.
type settlementOps struct {
	active       func() (uint32, error)
	leaderExited func() (bool, error)
	terminate    func() error
	exitCode     func() (*int, error)
}

func observeSettlement(ops settlementOps, cancel <-chan error, report func(error), interval time.Duration, cleanup bool) (*int, error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	var controlErr error
	reported := false
	unknown := func() {
		cleanup = true
		if !reported {
			report(fail("RUN_SETTLEMENT"))
			reported = true
		}
	}
	for {
		// Consume control before observing zero so a malformed control is not
		// hidden by concurrent natural completion.
		select {
		case e := <-cancel:
			controlErr = e
			cancel = nil
			cleanup = true
		default:
		}
		n, e := ops.active()
		if e != nil {
			unknown()
		} else if n == 0 {
			if ops.exitCode == nil {
				return nil, controlErr
			}
			code, e := ops.exitCode()
			if e != nil {
				unknown()
			} else {
				return code, controlErr
			}
		}
		if ops.leaderExited != nil {
			exited, e := ops.leaderExited()
			if e != nil {
				unknown()
			} else if exited {
				cleanup = true
			}
		}
		if cleanup && ops.terminate() != nil {
			unknown()
		}
		select {
		case e := <-cancel:
			controlErr = e
			cancel = nil
			cleanup = true
		case <-ticker.C:
		}
	}
}
