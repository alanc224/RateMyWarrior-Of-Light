package http

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gorilla/mux"
	log "github.com/sirupsen/logrus"
	httpSwagger "github.com/swaggo/http-swagger"
	"roob.re/ffxivapi"
	"roob.re/ffxivapi/lodestone"
)

type Api struct {
	*mux.Router
	xivapi      *ffxivapi.FFXIVAPI
	apiKey      string
	docsEnabled bool
}

func NewWithApi(api *ffxivapi.FFXIVAPI) *Api {
	h := &Api{
		Router: mux.NewRouter(),
		xivapi: api,
	}

	h.Use(logRequest)
	h.Use(h.requireAPIKey)

	// Unauthenticated health check, used for keep-alive pings and status checks
	h.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		rw.WriteHeader(http.StatusOK)
		_, _ = rw.Write([]byte("OK"))
	}).Methods(http.MethodGet, http.MethodHead)
	h.HandleFunc("/character/search", h.search).Methods(http.MethodGet)
	h.HandleFunc("/character/{id}", h.character).Methods(http.MethodGet)

	return h
}

// SetAPIKey requires every request except the health check to send this key in the X-Api-Key header.
// An empty key disables the check.
func (h *Api) SetAPIKey(key string) {
	h.apiKey = key
}

// EnableDocs serves the Swagger spec and UI under /doc
func (h *Api) EnableDocs() {
	h.docsEnabled = true
	h.HandleFunc("/swagger.yaml", func(w http.ResponseWriter, r *http.Request) {
		// Relative path to swagger.yaml from the working directory
		http.ServeFile(w, r, "http/swagger.yaml")
	}).Methods(http.MethodGet)
	h.PathPrefix("/doc").Handler(httpSwagger.Handler(httpSwagger.URL("/swagger.yaml"))).Methods(http.MethodGet)
}

func (h *Api) isPublicPath(path string) bool {
	if path == "/" {
		return true
	}
	if h.docsEnabled && (path == "/swagger.yaml" || strings.HasPrefix(path, "/doc")) {
		return true
	}
	return false
}

func (h *Api) requireAPIKey(next http.Handler) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if h.apiKey == "" || h.isPublicPath(r.URL.Path) {
			next.ServeHTTP(rw, r)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Api-Key")), []byte(h.apiKey)) != 1 {
			rw.WriteHeader(http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(rw, r)
	})
}

// upstreamError logs the real error and returns a generic message to the caller
func upstreamError(rw http.ResponseWriter, err error) {
	log.Errorf("lodestone request failed: %v", err)

	var herr lodestone.HTTPError
	if errors.As(err, &herr) && herr == http.StatusTooManyRequests {
		http.Error(rw, "lodestone rate limit reached", http.StatusTooManyRequests)
		return
	}
	http.Error(rw, "upstream lodestone error", http.StatusBadGateway)
}

func writeJSON(rw http.ResponseWriter, v interface{}) {
	rw.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(rw).Encode(v); err != nil {
		log.Errorf("encoding response: %v", err)
	}
}

func parsePositiveCharacterID(r *http.Request) (int, bool) {
	id, err := strconv.Atoi(mux.Vars(r)["id"])
	if err != nil || id <= 0 {
		return 0, false
	}
	return id, true
}

func (h *Api) search(rw http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	name := strings.TrimSpace(q.Get("name"))
	world := strings.TrimSpace(q.Get("world"))
	if name == "" {
		rw.WriteHeader(http.StatusBadRequest)
		return
	}

	page := 1
	if rawPage := strings.TrimSpace(q.Get("page")); rawPage != "" {
		parsed, err := strconv.Atoi(rawPage)
		if err != nil || parsed < 1 || parsed > ffxivapi.MaxSearchPages(world) {
			rw.WriteHeader(http.StatusBadRequest)
			return
		}
		page = parsed
	}

	pageResult, err := h.xivapi.SearchPageContext(r.Context(), name, world, page)
	if err != nil {
		upstreamError(rw, err)
		return
	}

	writeJSON(rw, pageResult)
}

func (h *Api) character(rw http.ResponseWriter, r *http.Request) {
	id, ok := parsePositiveCharacterID(r)
	if !ok {
		rw.WriteHeader(http.StatusBadRequest)
		return
	}

	character, err := h.xivapi.CharacterContext(r.Context(), id)
	var herr lodestone.HTTPError
	if errors.As(err, &herr) && herr == http.StatusNotFound {
		rw.WriteHeader(http.StatusNotFound)
		return
	}
	if err != nil {
		upstreamError(rw, err)
		return
	}

	writeJSON(rw, character)
}

func logRequest(handler http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		log.Infof("%s %s", request.Method, request.URL.Path)
		handler.ServeHTTP(writer, request)
	})
}
