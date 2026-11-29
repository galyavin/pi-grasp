package main

import (
	"bufio"
	"encoding/json"
	"os"
	"syscall"
)

var kernel = syscall.NewLazyDLL("kernel32.dll")

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--private-scratch" {
		path, err := privateBootstrapTemp()
		out := result(err)
		out.Path = path
		if json.NewEncoder(os.Stdout).Encode(out) != nil {
			if path != "" {
				_ = os.Remove(path)
			}
			os.Exit(1)
		}
		if err != nil {
			os.Exit(1)
		}
		return
	}
	code, err := execute()
	if err != nil {
		_ = json.NewEncoder(os.Stderr).Encode(result(err))
	}
	os.Exit(code)
}

func execute() (int, error) {
	if len(os.Args) != 2 || os.Args[1] != "--run" {
		return 1, fail("INVALID_REQUEST")
	}
	r := bufio.NewReaderSize(os.Stdin, 4096)
	line, err := readLine(r)
	if err != nil {
		return 1, fail("INVALID_REQUEST")
	}
	var request runRequest
	if err := decode(line, &request); err != nil {
		return 1, err
	}
	input, err := request.validate()
	if err != nil {
		return 1, err
	}
	return runOwned(request, input, controls(r), os.Stdout, os.Stderr)
}
