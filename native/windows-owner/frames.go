package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"io"
	"sync"
)

type runControls struct {
	cancel chan error
	once   sync.Once
}

func controls(r *bufio.Reader) *runControls {
	c := &runControls{cancel: make(chan error, 1)}
	go func() {
		line, err := readLine(r)
		if err == io.EOF || err == nil && string(line) == `{"op":"cancel"}` {
			c.stop(nil)
		} else {
			c.stop(fail("INVALID_REQUEST"))
		}
	}()
	return c
}

func (c *runControls) stop(err error) { c.once.Do(func() { c.cancel <- err }) }

func writeInputs(w io.WriteCloser, initial []byte, c *runControls) {
	defer w.Close()
	if _, err := w.Write(initial); err != nil {
		c.stop(fail("RUN_SETTLEMENT"))
	}
}

const maxStderrChunk = 32 * 1024

type runReporter struct {
	mu sync.Mutex
	w  io.Writer
}

func (r *runReporter) emit(v any) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return json.NewEncoder(r.w).Encode(v)
}

func (r *runReporter) diagnostic(e error) { _ = r.emit(result(e)) }
func (r *runReporter) settled(code *int) error {
	return r.emit(struct {
		Op              string `json:"op"`
		ActiveProcesses int    `json:"activeProcesses"`
		ExitCode        *int   `json:"exitCode"`
	}{"settled", 0, code})
}
func (r *runReporter) relayStderr(src io.Reader) error {
	b := make([]byte, maxStderrChunk)
	for {
		n, e := src.Read(b)
		if n > 0 {
			if err := r.emit(struct {
				Op   string `json:"op"`
				Data string `json:"data"`
			}{"stderr", base64.StdEncoding.EncodeToString(b[:n])}); err != nil {
				return err
			}
		}
		if e == io.EOF {
			return nil
		}
		if e != nil {
			return e
		}
	}
}
