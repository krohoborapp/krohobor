package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestFindToolPicksNewestAndPrunes(t *testing.T) {
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	for _, n := range []string{"ipatool-cpp-1.3.7-x" + ext, "ipatool-cpp-1.3.10-x" + ext, "ipatool-cpp-1.3.8-x" + ext, "ipatool-cpp-1.3.9-x" + ext + ".old", "idevice_id" + ext} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if got := filepath.Base(findTool(dir, "ipatool")); got != "ipatool-cpp-1.3.10-x"+ext {
		t.Fatalf("взят %s, а нужна самая новая версия 1.3.10", got)
	}
	pruneOldTools(dir, "ipatool")
	left, _ := filepath.Glob(filepath.Join(dir, "ipatool*"))
	if len(left) != 2 { // новая версия и отодвинутый .old
		t.Fatalf("после очистки осталось %v", left)
	}
	if _, err := os.Stat(filepath.Join(dir, "idevice_id"+ext)); err != nil {
		t.Fatal("чужие утилиты трогать нельзя")
	}
	if !fileVerLess("ipatool-cpp-1.3.7", "ipatool-cpp-1.3.8") || fileVerLess("ipatool-cpp-1.3.10", "ipatool-cpp-1.3.9") {
		t.Fatal("неверное сравнение версий")
	}
}

// На Linux: если самый новый модуль входа не запускается (старая glibc), берём более ранний, а не «неизвестную ошибку».
func TestFindToolFallsBackWhenNewestDoesNotStart(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("только Linux")
	}
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write("ipatool-cpp-1.3.8-linux-amd64", "echo 'x: libc.so.6: version GLIBC_2.43 not found' >&2; exit 1")
	write("ipatool-cpp-1.3.6-linux-amd64", "echo 'Not logged in.'; exit 1")
	if got := filepath.Base(findTool(dir, "ipatool")); got != "ipatool-cpp-1.3.6-linux-amd64" {
		t.Fatalf("взят %s, а рабочий — 1.3.6", got)
	}
	// после очистки рабочий модуль остаётся, а неработающий новый убирается
	pruneOldTools(dir, "ipatool")
	left, _ := filepath.Glob(filepath.Join(dir, "ipatool*"))
	if len(left) != 1 || filepath.Base(left[0]) != "ipatool-cpp-1.3.6-linux-amd64" {
		t.Fatalf("после очистки осталось %v", left)
	}
	// если оба рабочие — берётся новый
	write("ipatool-cpp-1.3.8-linux-amd64", "echo 'Not logged in.'")
	if got := filepath.Base(findTool(dir, "ipatool")); got != "ipatool-cpp-1.3.8-linux-amd64" {
		t.Fatalf("взят %s, а нужна 1.3.8", got)
	}
}

// Запасной модуль 1.3.6 не удаляется при очистке и находится как «другая версия» для повторного входа.
func TestFallbackToolKeptAndFound(t *testing.T) {
	dir := t.TempDir()
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	for _, n := range []string{"ipatool-cpp-1.3.6-x" + ext, "ipatool-cpp-1.3.7-x" + ext, "ipatool-cpp-1.3.8-x" + ext} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	tl := &Tools{BinDir: dir, Ipatool: findTool(dir, "ipatool")}
	pruneOldTools(dir, "ipatool")
	left, _ := filepath.Glob(filepath.Join(dir, "ipatool*"))
	if len(left) != 2 { // 1.3.8 и запасной 1.3.6; 1.3.7 убирается
		t.Fatalf("после очистки осталось %v", left)
	}
	if got := filepath.Base(tl.altIpatool()); got != "ipatool-cpp-1.3.6-x"+ext {
		t.Fatalf("запасной модуль: %q", got)
	}
}

func TestSSLFailRe(t *testing.T) {
	for _, s := range []string{"Login error: HTTP request failed: SSL peer certificate or SSH remote key was not OK", "curl: SSL connect error"} {
		if !sslFailRe.MatchString(s) {
			t.Errorf("не узнана: %q", s)
		}
	}
	if sslFailRe.MatchString("Did you forget your password?") {
		t.Error("пароль не SSL")
	}
}
