package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writeAuth(t *testing.T, tag string) {
	t.Helper()
	_ = os.MkdirAll(ipatoolHome(), 0o700)
	for _, f := range authFiles {
		if err := os.WriteFile(filepath.Join(ipatoolHome(), f), []byte(tag+f), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestParkAndUnpark(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	writeAuth(t, "ru-")
	if err := parkAccount(Account{LoggedIn: true, Email: "Ru@Mail.com", Name: "Рус", Storefront: "RU"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(ipatoolHome(), "login")); err == nil {
		t.Fatal("после parkAccount активный вход должен исчезнуть")
	}
	list := SavedAccounts()
	if len(list) != 1 || list[0].Email != "Ru@Mail.com" || list[0].Name != "Рус" || list[0].Storefront != "RU" {
		t.Fatalf("список: %+v", list)
	}
	// второй аккаунт на месте активного, потом меняем местами
	writeAuth(t, "us-")
	if err := parkAccount(Account{LoggedIn: true, Email: "us@icloud.com", Storefront: "US"}); err != nil {
		t.Fatal(err)
	}
	if n := len(SavedAccounts()); n != 2 {
		t.Fatalf("ждали 2 аккаунта, есть %d", n)
	}
	if err := unparkAccount("ru@mail.com"); err != nil { // регистр не важен
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(ipatoolHome(), "cookies"))
	if string(b) != "ru-cookies" {
		t.Fatalf("вернулся не тот вход: %q", b)
	}
	if n := len(SavedAccounts()); n != 1 {
		t.Fatalf("после возврата в запасе должен остаться 1, есть %d", n)
	}
}

func TestForgetAndUnsafeNames(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	writeAuth(t, "x-")
	if err := parkAccount(Account{LoggedIn: true, Email: "../../evil@x.com"}); err != nil {
		t.Fatal(err)
	}
	if d := safeAccountDirName("../../evil@x.com"); d != "_.._evil@x.com" && filepath.Base(d) != d {
		t.Fatalf("небезопасное имя папки: %q", d)
	}
	if err := ForgetAccount("nobody@x.com"); err == nil {
		t.Fatal("чужого аккаунта в списке нет — должна быть ошибка")
	}
	if err := ForgetAccount("../../evil@x.com"); err != nil {
		t.Fatal(err)
	}
	if n := len(SavedAccounts()); n != 0 {
		t.Fatalf("после «убрать» список должен быть пуст, есть %d", n)
	}
}
