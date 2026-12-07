FROM golang:1.25-alpine AS build

LABEL maintainer="Roberto Santalla <roobre@roobre.es>"

WORKDIR /app

COPY . .
RUN go mod download && \
    CGO_ENABLED=0 GOOS=linux go build -ldflags '-s -w' -o ffxivapi ./http/cmd

FROM alpine:3.22

# Install root CAs for HTTPS requests to the Lodestone and run as an unprivileged user
RUN apk add --no-cache ca-certificates && \
    addgroup -S app && adduser -S -G app app

WORKDIR /app
COPY --from=build /app/http/swagger.yaml /app/http/swagger.yaml
COPY --from=build /app/ffxivapi /app/ffxivapi

USER app
CMD ["/app/ffxivapi"]
