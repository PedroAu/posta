// Additive operational login result references. Tokens already live in sessions;
// revocation removes the reference while preserving the operation tombstone.
export const AUTH_SESSION_SCHEMA_SQL = `
CREATE TABLE login_operations(
 operation_id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,user_id TEXT NOT NULL,
 request_fingerprint TEXT NOT NULL CHECK(length(request_fingerprint)=64),
 session_token TEXT UNIQUE,state TEXT NOT NULL CHECK(state IN ('active','revoked')),
 expires INTEGER NOT NULL,created TEXT NOT NULL,
 CHECK((state='active' AND session_token IS NOT NULL) OR (state='revoked' AND session_token IS NULL))
);
CREATE TABLE logout_operations(operation_id TEXT PRIMARY KEY NOT NULL,request_fingerprint TEXT NOT NULL CHECK(length(request_fingerprint)=64),tenant TEXT,user_id TEXT,created TEXT NOT NULL);
CREATE TRIGGER login_operation_insert_guard BEFORE INSERT ON login_operations WHEN NEW.state!='active' OR NOT EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user JOIN tenants t ON t.id=u.tenant WHERE s.token=NEW.session_token AND s.user=NEW.user_id AND u.tenant=NEW.tenant AND t.demo=0 AND s.expires=NEW.expires) BEGIN SELECT RAISE(ABORT,'Login indisponível'); END;
CREATE TRIGGER login_operation_update_guard BEFORE UPDATE ON login_operations WHEN OLD.operation_id IS NOT NEW.operation_id OR OLD.tenant IS NOT NEW.tenant OR OLD.user_id IS NOT NEW.user_id OR OLD.request_fingerprint IS NOT NEW.request_fingerprint OR OLD.expires IS NOT NEW.expires OR OLD.created IS NOT NEW.created OR OLD.state!='active' OR NEW.state!='revoked' OR NEW.session_token IS NOT NULL BEGIN SELECT RAISE(ABORT,'Login imutável'); END;
CREATE TRIGGER login_operation_no_delete BEFORE DELETE ON login_operations BEGIN SELECT RAISE(ABORT,'Login imutável'); END;
CREATE TRIGGER login_operation_session_delete AFTER DELETE ON sessions BEGIN UPDATE login_operations SET session_token=NULL,state='revoked' WHERE session_token=OLD.token AND state='active'; END;
CREATE TRIGGER login_operation_session_update AFTER UPDATE ON sessions WHEN OLD.token IS NOT NEW.token OR OLD.user IS NOT NEW.user OR OLD.expires IS NOT NEW.expires BEGIN UPDATE login_operations SET session_token=NULL,state='revoked' WHERE session_token=OLD.token AND state='active'; END;
CREATE TRIGGER logout_operation_no_update BEFORE UPDATE ON logout_operations BEGIN SELECT RAISE(ABORT,'Logout imutável'); END;
CREATE TRIGGER logout_operation_no_delete BEFORE DELETE ON logout_operations BEGIN SELECT RAISE(ABORT,'Logout imutável'); END;
`;

// Separate forward migration: version0014 remains readable and byte-compatible.
// Historical unkeyed logout rows are preserved, but cannot authorize V4 replay.
export const AUTH_FINGERPRINT_SCHEMA_SQL = `
CREATE TABLE logout_operation_keys(operation_id TEXT PRIMARY KEY NOT NULL,key_id TEXT NOT NULL CHECK(length(key_id) BETWEEN 1 AND 128),state TEXT NOT NULL CHECK(state='confirmed'));
CREATE TRIGGER logout_operation_key_insert_guard BEFORE INSERT ON logout_operation_keys WHEN NOT EXISTS(SELECT 1 FROM logout_operations WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'Logout ausente'); END;
CREATE TRIGGER logout_operation_key_no_update BEFORE UPDATE ON logout_operation_keys BEGIN SELECT RAISE(ABORT,'Chave de logout imutável'); END;
CREATE TRIGGER logout_operation_key_no_delete BEFORE DELETE ON logout_operation_keys BEGIN SELECT RAISE(ABORT,'Chave de logout imutável'); END;
`;
