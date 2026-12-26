package main

import (
	"testing"
)

func TestResolveAPIKey(t *testing.T) {
	key, err := resolveAPIKey("secret-123", false)
	if err != nil || key != "secret-123" {
		t.Fatalf("expected configured key to succeed, got (%q, %v)", key, err)
	}

	key, err = resolveAPIKey("  secret-123  ", false)
	if err != nil || key != "secret-123" {
		t.Fatalf("expected padded key to be trimmed, got (%q, %v)", key, err)
	}

	if _, err := resolveAPIKey("", false); err == nil {
		t.Fatal("expected missing FFXIVAPI_KEY without allowAnonymous to fail closed")
	}

	if _, err := resolveAPIKey("   \t\n  ", false); err == nil {
		t.Fatal("expected whitespace-only FFXIVAPI_KEY without allowAnonymous to fail closed")
	}

	key, err = resolveAPIKey("", true)
	if err != nil || key != "" {
		t.Fatalf("expected allowAnonymous opt-in to succeed with empty key, got (%q, %v)", key, err)
	}

	key, err = resolveAPIKey("   ", true)
	if err != nil || key != "" {
		t.Fatalf("expected allowAnonymous opt-in with whitespace-only key to yield empty key, got (%q, %v)", key, err)
	}
}
