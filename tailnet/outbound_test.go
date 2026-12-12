package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAllowList(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tailnet-hosts")
	list := newAllowList(path)
	if list.Allowed("mac.tail1234.ts.net:22") {
		t.Fatal("a missing file must allow nothing")
	}
	if err := os.WriteFile(path, []byte("# machines\nmac.tail1234.ts.net\n100.101.102.103  # the phone\n\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	list.reload()
	for _, ok := range []string{"mac.tail1234.ts.net:22", "MAC.tail1234.ts.net:22", "100.101.102.103:22"} {
		if !list.Allowed(ok) {
			t.Errorf("%s should be allowed", ok)
		}
	}
	for _, no := range []string{"other.tail1234.ts.net:22", "100.101.102.104:22", "nas.lan:22"} {
		if list.Allowed(no) {
			t.Errorf("%s should not be allowed", no)
		}
	}
	// A machine removed is a line gone: the file is re-read, nothing is kept.
	if err := os.WriteFile(path, []byte("100.101.102.103\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	list.reload()
	if list.Allowed("mac.tail1234.ts.net:22") || !list.Allowed("100.101.102.103:22") {
		t.Fatal("the list should follow the file")
	}
}
