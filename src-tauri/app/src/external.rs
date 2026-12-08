use url::{Host, Url};

pub fn should_open_externally(target: &Url) -> bool {
    if target.scheme() != "https"
        || target.port_or_known_default() != Some(443)
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return false;
    }

    let Some(Host::Domain(domain)) = target.host() else {
        return false;
    };
    let domain = domain.trim_end_matches('.');
    domain == "github.com"
        || domain.ends_with(".github.com")
        || domain == "dev.azure.com"
        || domain.ends_with(".dev.azure.com")
        || domain == "visualstudio.com"
        || domain.ends_with(".visualstudio.com")
        || domain == "login.microsoftonline.com"
}
