ALTER TABLE enterprises ADD COLUMN connection_server text NOT NULL DEFAULT 'main'
  CHECK (connection_server IN ('main','nuhov')),
  ADD CONSTRAINT enterprises_entry_host CHECK (connection_server = 'main' OR NULLIF(subdomain,'') IS NOT NULL);
-- Фактически переключённая организация, не любая запись с похожим именем.
UPDATE enterprises SET connection_server='nuhov'
 WHERE id='90c81ca0-00c9-4a36-aacd-139792467e11' AND subdomain='vdoh';
-- Повторяем только настройку адреса, не создание предприятия.
ALTER TABLE enterprises ADD COLUMN entry_state text NOT NULL DEFAULT 'done'
 CHECK (entry_state IN ('done','queued','checking','credentials','failed')),
 ADD COLUMN entry_retry_at timestamptz;
CREATE FUNCTION foodflow_entry_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.subdomain IS DISTINCT FROM NEW.subdomain AND
      (OLD.connection_server='nuhov' OR OLD.entry_state <> 'done') THEN
     RAISE EXCEPTION 'Сначала верните адрес на основной сервер и дождитесь переключения' USING ERRCODE='23514',CONSTRAINT='entry_rename';
   END IF;
   IF OLD.connection_server=NEW.connection_server THEN RETURN NEW; END IF;
 ELSIF NEW.connection_server='main' THEN RETURN NEW;
 END IF;
 NEW.entry_state='queued';
 NEW.entry_retry_at=now();
 RETURN NEW;
END; $$;
CREATE TRIGGER foodflow_entry_change BEFORE INSERT OR UPDATE OF subdomain,connection_server ON enterprises
 FOR EACH ROW EXECUTE FUNCTION foodflow_entry_changed();
