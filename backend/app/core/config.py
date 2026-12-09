"""Settings shared by local development, Supabase authentication, and AI services."""

from pathlib import Path
from uuid import UUID

from pydantic import AnyHttpUrl, Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    database_url: SecretStr | None = Field(
        default=None, validation_alias="DATABASE_URL"
    )
    database_url_unpooled: SecretStr | None = Field(
        default=None, validation_alias="DATABASE_URL_UNPOOLED"
    )
    neon_auth_base_url: AnyHttpUrl | None = Field(
        None, validation_alias="NEON_AUTH_BASE_URL"
    )
    neon_auth_jwks_url: AnyHttpUrl | None = Field(
        None, validation_alias="NEON_AUTH_JWKS_URL"
    )
    aws_endpoint_url_s3: AnyHttpUrl | None = Field(
        None, validation_alias="AWS_ENDPOINT_URL_S3"
    )
    aws_region: str | None = Field(None, validation_alias="AWS_REGION")
    aws_access_key_id: SecretStr | None = Field(
        None, validation_alias="AWS_ACCESS_KEY_ID"
    )
    aws_secret_access_key: SecretStr | None = Field(
        None, validation_alias="AWS_SECRET_ACCESS_KEY"
    )
    allowed_user_id: UUID | None = None
    app_name: str = "FinGenie API"
    cors_origins: list[str] = ["http://localhost:5173", "http://127.0.0.1:5173"]
    supabase_url: AnyHttpUrl | None = None
    supabase_publishable_key: SecretStr | None = None

    rate_limit_ai_requests: int = Field(default=10, ge=1, le=10000)
    rate_limit_upload_requests: int = Field(default=5, ge=1, le=10000)
    rate_limit_window_seconds: int = Field(default=60, ge=1, le=86400)
    rate_limit_max_buckets: int = Field(default=10000, ge=1, le=100000)

    @field_validator(
        "rate_limit_ai_requests",
        "rate_limit_upload_requests",
        "rate_limit_window_seconds",
        "rate_limit_max_buckets",
        mode="before",
    )
    @classmethod
    def require_integer_limits(cls, value: object) -> object:
        if isinstance(value, (bool, float)):
            raise ValueError("Request limits must be positive whole numbers")
        return value

    @field_validator("supabase_url", "supabase_publishable_key", mode="before")
    @classmethod
    def blank_is_unconfigured(cls, value: object) -> object:
        return None if isinstance(value, str) and not value.strip() else value

    @field_validator("supabase_url")
    @classmethod
    def validate_supabase_url(cls, value: AnyHttpUrl | None) -> AnyHttpUrl | None:
        if value is None:
            return None
        if value.username or value.password or value.query or value.fragment:
            raise ValueError("Use only the Supabase project origin")
        if value.path not in (None, "", "/"):
            raise ValueError("Use the project URL without an API path")
        if value.scheme != "https" and value.host not in (
            "localhost",
            "127.0.0.1",
            "[::1]",
        ):
            raise ValueError("Supabase requires HTTPS except for local development")
        return value

    @field_validator("supabase_publishable_key")
    @classmethod
    def validate_publishable_key(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None and not value.get_secret_value().startswith(
            "sb_publishable_"
        ):
            raise ValueError("Use a Supabase publishable key, not an elevated key")
        return value

    # --- Groq LLM Configuration ---
    # SecretStr protects the API key from leaking into server logs or traceback prints
    groq_api_key: SecretStr | None = None
    # Default model on Groq: high-reasoning model with native tool calling
    groq_model: str = "openai/gpt-oss-120b"
    # Base URL for Groq's OpenAI-compatible chat completions API
    groq_base_url: str = "https://api.groq.com/openai/v1"

    # --- Gemini LLM Configuration (Interactions API v1) ---
    llm_provider: str = "auto"  # "auto" | "groq" | "gemini"
    gemini_api_key: SecretStr | None = None
    gemini_model: str = "gemini-4-hydrogen"
    gemini_base_url: str = "https://generativelanguage.googleapis.com/v1"

    number_guard_strict: bool = False

    model_config = SettingsConfigDict(
        env_file=Path(__file__).resolve().parents[2] / ".env",
        env_prefix="FINGENIE_",
        extra="ignore",
        hide_input_in_errors=True,
    )


settings = Settings()


def get_settings() -> Settings:
    """Dependency override point for tests; public health needs no Supabase config."""
    return settings
