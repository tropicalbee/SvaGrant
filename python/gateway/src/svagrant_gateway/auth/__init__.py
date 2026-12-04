"""Isolated gateway authentication contexts."""

from .config import AuthConfig, AuthConfigurationError, load_auth_config
from .principals import (
    AgentPrincipal,
    CitizenPrincipal,
    ServicePrincipal,
    WalletServicePrincipal,
    agent_principal,
    citizen_principal,
    service_principal,
    wallet_service_principal,
)
from .repository import AuthRepository, SqlAuthRepository
from .routes import install_auth_routes

__all__ = [
    "AuthConfig",
    "AuthConfigurationError",
    "load_auth_config",
    "AgentPrincipal",
    "CitizenPrincipal",
    "ServicePrincipal",
    "WalletServicePrincipal",
    "agent_principal",
    "citizen_principal",
    "service_principal",
    "wallet_service_principal",
    "AuthRepository",
    "SqlAuthRepository",
    "install_auth_routes",
]
