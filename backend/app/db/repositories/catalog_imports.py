"""PostgreSQL overlay for immutable administrator-authored catalog packages."""
import json
from .base import BaseRepository

class CatalogImportsRepository(BaseRepository):
    def lock(self,*,shared=True):
        statement='SELECT pg_advisory_xact_lock_shared(hashtextextended(%s,0))' if shared else 'SELECT pg_advisory_xact_lock(hashtextextended(%s,0))'
        self.database.execute(statement,('analyst:catalog-imports',))
    def package(self,package_id):
        return self.database.first('SELECT * FROM catalog_import_packages WHERE package_id=%s',(package_id,))
    def packages(self):
        return self.database.all('SELECT package_id,package_hash,version,archived,domain_count,exercise_count,created_at,updated_at FROM catalog_import_packages ORDER BY created_at DESC,package_id')
    def domains(self,*,include_archived=True):
        return self.database.all('SELECT d.domain_id,d.package_id,d.definition_json,p.archived FROM catalog_import_domains d JOIN catalog_import_packages p USING(package_id)'+(''if include_archived else ' WHERE p.archived=FALSE')+' ORDER BY d.domain_id')
    def domain(self,domain_id,*,include_archived=False):
        return self.database.first('SELECT d.domain_id,d.package_id,d.definition_json,p.archived FROM catalog_import_domains d JOIN catalog_import_packages p USING(package_id) WHERE d.domain_id=%s'+(''if include_archived else ' AND p.archived=FALSE'),(domain_id,))
    def exercises(self,lab=None,domain=None,grade=None,*,include_archived=False):
        where=[];params=[]
        if not include_archived:where+=['p.archived=FALSE','COALESCE(dp.archived,FALSE)=FALSE']
        for column,value in [('e.lab',lab),('e.domain_id',domain)]:
            if value is not None:where.append(column+'=%s');params.append(value)
        if grade is not None:where.append("e.definition_json::jsonb->>'level'=%s");params.append(grade)
        return self.database.all('SELECT e.* FROM catalog_import_exercises e JOIN catalog_import_packages p ON p.package_id=e.package_id LEFT JOIN catalog_import_domains d ON d.domain_id=e.domain_id LEFT JOIN catalog_import_packages dp ON dp.package_id=d.package_id'+(' WHERE '+' AND '.join(where)if where else '')+' ORDER BY e.lab,e.domain_id,e.exercise_id',tuple(params))
    def exercise(self,lab,domain,exercise_id,*,include_archived=False):
        return self.database.first('SELECT e.* FROM catalog_import_exercises e JOIN catalog_import_packages p ON p.package_id=e.package_id LEFT JOIN catalog_import_domains d ON d.domain_id=e.domain_id LEFT JOIN catalog_import_packages dp ON dp.package_id=d.package_id WHERE e.lab=%s AND e.domain_id=%s AND e.exercise_id=%s'+(''if include_archived else ' AND p.archived=FALSE AND COALESCE(dp.archived,FALSE)=FALSE'),(lab,domain,exercise_id))
    def capacity(self):
        return self.database.first('SELECT count(*) AS packages,COALESCE(sum(octet_length(package_json)),0) AS bytes,(SELECT count(*)FROM catalog_import_domains)AS domains,(SELECT count(*)FROM catalog_import_exercises)AS exercises FROM catalog_import_packages')
    def insert(self,value,digest,user_id,now):
        from app.schemas.catalog_imports import canonical_json
        self.database.run('INSERT INTO catalog_import_packages(package_id,package_hash,package_json,domain_count,exercise_count,imported_by,created_at,updated_at)VALUES(%s,%s,%s,%s,%s,%s,%s,%s)',(value['packageId'],digest,canonical_json(value),len(value['domains']),len(value['exercises']),user_id,now,now))
        for domain in value['domains']:
            self.database.run('INSERT INTO catalog_import_domains(domain_id,package_id,definition_json)VALUES(%s,%s,%s)',(domain['id'],value['packageId'],canonical_json(domain)))
        for ex in value['exercises']:
            self.database.run('INSERT INTO catalog_import_exercises(lab,domain_id,exercise_id,package_id,definition_json)VALUES(%s,%s,%s,%s,%s)',(ex['lab'],ex['domainId'],ex['id'],value['packageId'],canonical_json(ex)))
    def archive(self,package_id,archived,version,now):
        return self.database.first('UPDATE catalog_import_packages SET archived=%s,version=%s,updated_at=%s WHERE package_id=%s RETURNING *',(archived,version,now,package_id))
