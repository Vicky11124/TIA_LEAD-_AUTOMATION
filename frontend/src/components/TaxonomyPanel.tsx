import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import './Stage2Panels.css';

interface CountryItem {
  code: string;
  name: string;
  region: string;
  calling_code: string;
  is_enabled: number;
}

interface IndustryItem {
  code: string;
  name: string;
  description: string | null;
  is_enabled: number;
  is_custom: number;
  mappings: Array<{
    id: number;
    mapping_type: string;
    source_pattern: string;
    source_label: string | null;
  }>;
}

function TaxonomyPanel() {
  const [countries, setCountries] = useState<CountryItem[]>([]);
  const [industries, setIndustries] = useState<IndustryItem[]>([]);
  const [countrySearch, setCountrySearch] = useState('');
  const [industrySearch, setIndustrySearch] = useState('');

  const [newIndName, setNewIndName] = useState('');
  const [newIndDesc, setNewIndDesc] = useState('');
  const [newIndKeywords, setNewIndKeywords] = useState('');
  const [mapIndCode, setMapIndCode] = useState('retail');
  const [mapType, setMapType] = useState('sic_uk');
  const [mapPattern, setMapPattern] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadCountries = useCallback(async () => {
    const res = await axios.get(`/api/countries?search=${encodeURIComponent(countrySearch)}`);
    setCountries(res.data.items || []);
  }, [countrySearch]);

  const loadIndustries = useCallback(async () => {
    const res = await axios.get(`/api/industries?search=${encodeURIComponent(industrySearch)}`);
    setIndustries(res.data.items || []);
  }, [industrySearch]);

  useEffect(() => {
    loadCountries().catch(() => {});
  }, [loadCountries]);

  useEffect(() => {
    loadIndustries().catch(() => {});
  }, [loadIndustries]);

  const toggleCountry = async (c: CountryItem) => {
    await axios.patch(`/api/countries/${c.code}`, { is_enabled: !c.is_enabled });
    loadCountries();
  };

  const toggleIndustry = async (ind: IndustryItem) => {
    await axios.patch(`/api/industries/${ind.code}`, { is_enabled: !ind.is_enabled });
    loadIndustries();
  };

  const handleCreateIndustry = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setMessage(null);
    try {
      await axios.post('/api/industries', {
        name: newIndName,
        description: newIndDesc,
        keywords: newIndKeywords.split(',').map((s) => s.trim()).filter(Boolean)
      });
      setNewIndName('');
      setNewIndDesc('');
      setNewIndKeywords('');
      setMessage('Industry category added.');
      loadIndustries();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Failed to add industry');
    }
  };

  const handleAddMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setMessage(null);
    try {
      await axios.post(`/api/industries/${mapIndCode}/mappings`, {
        mappingType: mapType,
        sourcePattern: mapPattern
      });
      setMapPattern('');
      setMessage('Industry mapping added.');
      loadIndustries();
    } catch (err: any) {
      setErrorMsg(err.response?.data?.error || 'Failed to add mapping');
    }
  };

  return (
    <div>
      {errorMsg && <div className="stage2-error">{errorMsg}</div>}
      {message && <div className="stage2-success">{message}</div>}

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Country Management (Module K)</h2>
          <input
            type="text"
            className="search-input"
            placeholder="Filter countries..."
            value={countrySearch}
            onChange={(e) => setCountrySearch(e.target.value)}
          />
        </div>
        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>ISO</th>
                <th>Country</th>
                <th>Region</th>
                <th>Calling Code</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {countries.map((c) => (
                <tr key={c.code}>
                  <td><strong>{c.code}</strong></td>
                  <td>{c.name}</td>
                  <td>{c.region}</td>
                  <td>{c.calling_code}</td>
                  <td>
                    <span className={`status-pill ${c.is_enabled ? 'ok' : 'muted'}`}>
                      {c.is_enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </td>
                  <td>
                    <button type="button" className="btn btn-secondary" onClick={() => toggleCountry(c)}>
                      {c.is_enabled ? 'Disable' : 'Enable'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="stage2-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <h2>Industry Management &amp; SIC/NAICS/OSM Mappings</h2>
          <input
            type="text"
            className="search-input"
            placeholder="Filter industries..."
            value={industrySearch}
            onChange={(e) => setIndustrySearch(e.target.value)}
          />
        </div>

        <div className="stage2-table-wrap">
          <table className="stage2-table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Industry</th>
                <th>Mappings</th>
                <th>Status</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {industries.map((ind) => (
                <tr key={ind.code}>
                  <td><code>{ind.code}</code></td>
                  <td>
                    <strong>{ind.name}</strong>
                    {ind.description && <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{ind.description}</div>}
                  </td>
                  <td>
                    {ind.mappings.length === 0 ? 'Keyword/Fallback' : ind.mappings.slice(0, 6).map((m) => (
                      <span key={m.id} className="status-pill muted" style={{ marginRight: '4px', marginBottom: '4px' }}>
                        {m.mapping_type}:{m.source_pattern}
                      </span>
                    ))}
                    {ind.mappings.length > 6 && <span style={{ fontSize: '0.78rem' }}>+{ind.mappings.length - 6} more</span>}
                  </td>
                  <td>
                    <span className={`status-pill ${ind.is_enabled ? 'ok' : 'muted'}`}>
                      {ind.is_enabled ? 'Enabled' : 'Disabled'}
                    </span>
                  </td>
                  <td>
                    <button type="button" className="btn btn-secondary" onClick={() => toggleIndustry(ind)}>
                      {ind.is_enabled ? 'Disable' : 'Enable'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h3>Add New Industry Category</h3>
        <form onSubmit={handleCreateIndustry} className="stage2-form-grid">
          <div className="stage2-field">
            <label>Industry Name</label>
            <input type="text" required value={newIndName} onChange={(e) => setNewIndName(e.target.value)} placeholder="e.g. Logistics & Freight" />
          </div>
          <div className="stage2-field">
            <label>Description</label>
            <input type="text" value={newIndDesc} onChange={(e) => setNewIndDesc(e.target.value)} placeholder="Shipping, warehousing, courier services" />
          </div>
          <div className="stage2-field">
            <label>Keywords (comma-separated)</label>
            <input type="text" value={newIndKeywords} onChange={(e) => setNewIndKeywords(e.target.value)} placeholder="logistics, freight, shipping" />
          </div>
          <div className="stage2-field" style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button type="submit" className="btn btn-primary">Add Industry</button>
          </div>
        </form>

        <h3>Add SIC / NAICS / OSM / Label Mapping</h3>
        <form onSubmit={handleAddMapping} className="stage2-form-grid">
          <div className="stage2-field">
            <label>Target Industry</label>
            <select value={mapIndCode} onChange={(e) => setMapIndCode(e.target.value)}>
              {industries.map((i) => (
                <option key={i.code} value={i.code}>{i.name}</option>
              ))}
            </select>
          </div>
          <div className="stage2-field">
            <label>Mapping Type</label>
            <select value={mapType} onChange={(e) => setMapType(e.target.value)}>
              <option value="sic_uk">UK SIC Code / Prefix</option>
              <option value="sic_us">US SIC Code / Prefix</option>
              <option value="naics">NAICS Code / Prefix</option>
              <option value="osm_tag">OSM Tag (e.g. office=it)</option>
              <option value="source_label">Source Label</option>
            </select>
          </div>
          <div className="stage2-field">
            <label>Pattern</label>
            <input type="text" required value={mapPattern} onChange={(e) => setMapPattern(e.target.value)} placeholder="e.g. 4941 or office=logistics" />
          </div>
          <div className="stage2-field" style={{ display: 'flex', alignItems: 'flex-end' }}>
            <button type="submit" className="btn btn-secondary">Add Mapping</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default TaxonomyPanel;

