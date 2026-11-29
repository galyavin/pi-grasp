package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const maxLine = 2 * 1024 * 1024
const maxInput = 1024 * 1024

type failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *failure) Error() string { return e.Code }
func fail(code string) *failure {
	messages := map[string]string{
		"INVALID_REQUEST": "Invalid or oversized native process request.",
		"RUN_START":       "Owned process could not enter its Job. Check the executable and Windows process policy.",
		"RUN_SETTLEMENT":  "Owned process cleanup is not yet observed.",
	}
	return &failure{code, messages[code]}
}

type response struct {
	Version int      `json:"version"`
	OK      bool     `json:"ok"`
	Path    string   `json:"path,omitempty"`
	Error   *failure `json:"error,omitempty"`
}

func result(err error) response {
	r := response{Version: 1, OK: err == nil}
	if err != nil {
		if e, ok := err.(*failure); ok {
			r.Error = e
		} else {
			r.Error = fail("INVALID_REQUEST")
		}
	}
	return r
}

// A terminating LF is required. Never scan arbitrary EOF-delimited input or
// echo decoder/OS errors: they may contain a credential or invocation value.
func readLine(r *bufio.Reader) ([]byte, error) {
	var out []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(out)+len(part) > maxLine {
			return nil, fail("INVALID_REQUEST")
		}
		out = append(out, part...)
		if err == nil {
			return out[:len(out)-1], nil
		}
		if err != bufio.ErrBufferFull {
			if err == io.EOF && len(out) == 0 {
				return nil, io.EOF
			}
			return nil, fail("INVALID_REQUEST")
		}
	}
}

// encoding/json replaces unpaired surrogate escapes. Reject rather than
// silently change a raw credential value or executable invocation.
func validEscapes(data []byte) bool {
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		i++
		if i >= len(data) {
			return false
		}
		if data[i] != 'u' {
			continue
		}
		if i+4 >= len(data) {
			return false
		}
		n, e := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
		if e != nil {
			return false
		}
		i += 4
		if n >= 0xdc00 && n <= 0xdfff {
			return false
		}
		if n >= 0xd800 && n <= 0xdbff {
			if i+6 >= len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
				return false
			}
			low, e := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
			if e != nil || low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}
func decode(data []byte, dst any) error {
	if len(data) > maxLine || !utf8.Valid(data) || !json.Valid(data) || !validEscapes(data) {
		return fail("INVALID_REQUEST")
	}
	// Reject duplicate keys (also inside env); encoding/json otherwise silently
	// accepts conflicting instructions. Cap nesting before recursive traversal.
	d := json.NewDecoder(bytes.NewReader(data))
	var walk func(int) error
	walk = func(depth int) error {
		if depth > 16 {
			return fail("INVALID_REQUEST")
		}
		t, e := d.Token()
		if e != nil {
			return e
		}
		if v, ok := t.(json.Delim); ok {
			if v == '{' {
				seen := map[string]bool{}
				for d.More() {
					k, e := d.Token()
					if e != nil {
						return e
					}
					s := k.(string)
					if seen[s] {
						return fail("INVALID_REQUEST")
					}
					seen[s] = true
					if e = walk(depth + 1); e != nil {
						return e
					}
				}
			} else if v == '[' {
				for d.More() {
					if e := walk(depth + 1); e != nil {
						return e
					}
				}
			} else {
				return fail("INVALID_REQUEST")
			}
			_, e = d.Token()
			return e
		}
		return nil
	}
	if walk(0) != nil {
		return fail("INVALID_REQUEST")
	}
	d = json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(dst) != nil {
		return fail("INVALID_REQUEST")
	}
	// Require exact spelling of struct keys, not encoding/json's case folding.
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || fields == nil {
		return fail("INVALID_REQUEST")
	}
	if _, ok := dst.(*runRequest); ok {
		if raw, present := fields["input"]; present && bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			return fail("INVALID_REQUEST")
		}
	}
	if _, isRun := dst.(*runRequest); isRun {
		var args []json.RawMessage
		var env map[string]json.RawMessage
		_ = json.Unmarshal(fields["args"], &args)
		_ = json.Unmarshal(fields["env"], &env)
		for _, raw := range appendRawValues(args, env) {
			if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
				return fail("INVALID_REQUEST")
			}
		}
	}
	encoded, _ := json.Marshal(dst)
	var accepted map[string]json.RawMessage
	_ = json.Unmarshal(encoded, &accepted)
	for k := range fields {
		if _, ok := accepted[k]; !ok {
			return fail("INVALID_REQUEST")
		}
	}
	if d.Decode(new(any)) != io.EOF {
		return fail("INVALID_REQUEST")
	}
	return nil
}

func appendRawValues(args []json.RawMessage, env map[string]json.RawMessage) []json.RawMessage {
	for _, raw := range env {
		args = append(args, raw)
	}
	return args
}

type runRequest struct {
	Executable string            `json:"executable"`
	Args       []string          `json:"args"`
	Cwd        string            `json:"cwd"`
	Env        map[string]string `json:"env"`
	Input      *string           `json:"input,omitempty"`
	JobID      string            `json:"jobId"`
}

// One-use, caller-generated random UUIDv4; fixed case makes exact names unique.
var jobIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

func decodeBase64(s string, limit int) ([]byte, error) {
	if len(s) > base64.StdEncoding.EncodedLen(limit) || strings.ContainsAny(s, "\r\n") {
		return nil, fail("INVALID_REQUEST")
	}
	b, e := base64.StdEncoding.Strict().DecodeString(s)
	if e != nil || len(b) > limit {
		return nil, fail("INVALID_REQUEST")
	}
	return b, nil
}

func (r runRequest) validate() ([]byte, error) {
	if !jobIDPattern.MatchString(r.JobID) || !filepath.IsAbs(r.Executable) || !filepath.IsAbs(r.Cwd) || r.Env == nil || r.Args == nil || len(r.Args) > 4096 {
		return nil, fail("INVALID_REQUEST")
	}
	total := len(r.Executable) + len(r.Cwd)
	for _, s := range append([]string{r.Executable, r.Cwd}, r.Args...) {
		if strings.ContainsRune(s, 0) {
			return nil, fail("INVALID_REQUEST")
		}
		total += len(s)
	}
	keys := map[string]bool{}
	for k, v := range r.Env {
		folded := strings.ToUpper(k)
		if k == "" || strings.ContainsAny(k, "=\x00") || strings.ContainsRune(v, 0) || keys[folded] {
			return nil, fail("INVALID_REQUEST")
		}
		keys[folded] = true
		total += len(k) + len(v) + 2
	}
	if total > maxInput {
		return nil, fail("INVALID_REQUEST")
	}
	var input []byte
	if r.Input != nil {
		var err error
		input, err = decodeBase64(*r.Input, maxInput)
		if err != nil {
			return nil, err
		}
	}
	return input, nil
}
