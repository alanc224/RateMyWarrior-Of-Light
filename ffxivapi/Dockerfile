FROM golang:1.27-alpine AS build

RUN apk add --no-cache ca-certificates

WORKDIR /app

# Download modules first so source edits preserve the Docker dependency layer cache
COPY go.mod go.sum ./
RUN go mod download
RUN go mod verify

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags '-s -w' -o /app/ffxivapi ./http/cmd

FROM scratch

COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /app/ffxivapi /ffxivapi

EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/ffxivapi"]
