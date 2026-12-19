import hmac


def scoped_key(secret: str, namespace: str, identifier: str) -> str:
    scope = namespace.encode()
    return hmac.digest(
        secret.encode(), len(scope).to_bytes(2, "big") + scope + identifier.encode(), "sha256",
    ).hex()
